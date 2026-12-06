在多核计算机体系结构中，同步原语绝不仅仅是软件层的“几行循环代码”——**同步本质上是对缓存一致性协议（Cache Coherence）与片上互连网络（Interconnect）带宽的极限压测**。本精学指南站在模块 II（缓存一致性 L10–L12 → 互连网络 L15 → 同步原语 L16 → 无锁与事务内存 L17–L18）的交汇点，将硬件原子指令微架构、六种自旋锁的一致性流量数学推导、MCS 链表交接竞态窗口、集中式屏障死锁证明与树形/散布屏障拓扑分析彻底打通。

---

## 1. 系统定位与核心问题地图

前序课程（L10–L12）已经揭示：在监听总线或目录式多处理器中，**写失效（Write-Invalidate）协议下的写操作成本远高于读操作**——一次普通的本地读命中（`S` 或 `E/M` 态）仅耗费 1–4 周期且零互连流量；而一次需要获取独占权的写请求（`BusRdX` / `Upgrade`）则会引发全系统或目录追踪范围内的缓存行失效，消耗数十至数百周期并挤占共享互连带宽。

<div class="callout" markdown="1">
**核心工程洞察：同步设计的唯一第一性原理**

在共享内存多处理器上设计高性能锁与屏障，其核心目标可以归结为三句话：
1. **等待期间零写流量**：等待线程必须在本地缓存的 `S`（或 `E/M`）态中自旋读，绝不在持锁/等待期间发射 `BusRdX`。
2. **交接瞬间定向唤醒**：资源释放时，应尽可能只失效**唯一一个**后继者的缓存行（$O(1)$ 流量），而非广播失效全部 $P-1$ 个等待者（$O(P)$ 甚至引发 $O(P^2)$ 争抢风暴）。
3. **拓扑并行化消除串行热点**：当 $P$ 增大且互连支持并行通信（如 2D Mesh/Torus/Fat-Tree）时，必须通过树形汇聚或对称散布将 $O(P)$ 的全局串行关键路径（Span）压缩至 $O(\log P)$。
</div>

### 1.1 忙等待 vs 阻塞：硬件延迟量级决策边界

从微架构延迟视角看，选择自旋锁（Busy Waiting）还是操作系统阻塞互斥锁（Blocking Mutex）取决于预期等待时间 $T_{\text{wait}}$ 与上下文切换开销 $T_{\text{ctx}}$ 的对比：

- **操作系统阻塞切换成本**：用户态陷入内核态（System Call） + 调度器选核与线程队列操作 + 寄存器/页表/TLB 上下文切换 + 唤醒后重新预热 L1/L2 Cache，总开销通常在 **$2\text{--}20\ \mu\text{s}$**（约 $6\times 10^3 \sim 6\times 10^4$ 个 CPU 时钟周期）。
- **无竞争/短临界区自旋成本**：一次原子指令加短临界区执行仅需 **$10\text{--}200\ \text{ns}$**（几十至几百个周期）。
- **结论**：当临界区极短（$T_{\text{wait}} \ll 2 T_{\text{ctx}}$）且系统未过度订阅（物理核数 $\ge$ 活跃线程数）时，忙等待显著胜出；反之，若系统过度订阅（例如锁持有者被 OS 抢占换出），自旋线程将白白烧尽整个时间片导致严重性能塌缩（Lock Holder Preemption 问题）。工业界主流实现（如 Linux `futex` 自适应互斥锁）通常采取**先短时自旋、超时再阻塞**的混合策略。

---

## 2. 硬件原子指令微架构：`TS`、`Fetch-and-Op`、`CAS` 与 `LL/SC`

普通指令序列 `ld` → `cmp` → `st` 之所以失败，是因为处理器在 `ld` 与 `st` 之间允许其他核心通过缓存一致性协议夺走该缓存行并完成写入。硬件原子读-改-写（RMW）指令从微架构层面关闭了这一竞态窗口。

### 2.1 Cache Locking：现代 CPU 如何实现单条原子指令？

早期多处理器执行 x86 `lock` 前缀指令时会直接拉高物理总线的 `LOCK#` 信号线，锁死整个内存总线（Bus Locking），导致所有核心哪怕访问毫不相干的内存地址也会被全部卡住。

现代多核处理器几乎全部采用 **Cache Locking（缓存锁）** 机制实现 `test_and_set`、`lock xadd`（`fetch_and_add`）、`xchg` 与 `lock cmpxchg`（`CAS`）：
1. 处理器核心向片上互连发起 `BusRdX`（或目录 `GetM`），将目标缓存行以 **`M`（Modified）独占态**取入本地 L1 Data Cache。
2. 在极短的原子窗口（读出旧值 → ALU 计算/比较 → 写回新值到 L1 Cache）内，该核的缓存控制器**暂缓响应**任何针对该缓存行地址的外部 Snoop 探测或目录失效请求。
3. 写回完成并提交后，恢复对外响应 Snoop 请求。

由于原子性被完全限定在目标缓存行的 `M` 态独占窗口内，**其他核心访问不同缓存行的访存操作完全不受阻塞**。需要注意的是，若原子操作跨越了两条缓存行边界（未对齐原子访问，Split Lock），硬件无法锁定单行，被迫退化为昂贵的全局总线锁（性能暴跌数十倍）。

### 2.2 四类核心硬件原子原语对比

| 硬件原语 | 典型 ISA 指令 | 核心语义 | 典型用途 | 优缺点与硬件特征 |
| :--- | :--- | :--- | :--- | :--- |
| **Test-and-Set (`TS`)** | 旧式 `ts` / x86 `xchg reg, [mem]` | 读旧值并无条件置 `1` | TS / TTS 锁、退避锁 | 表达能力弱（共识数 Consensus Number = 2），无法直接实现通用无锁结构 |
| **Fetch-and-Op** | x86 `lock xadd`、ARM `LDADD`、RISC-V `AMOADD` | 原子读旧值并执行加/减/交换/位运算 | Ticket 锁、数组锁、MCS 入队（`swap`）、屏障计数器 | 单指令完成，高竞争下无重试活锁；现代网络/片上互连甚至可在 LLC/目录端就地执行（Far Atomics） |
| **Compare-and-Swap (`CAS`)** | x86 `lock cmpxchg` | 若 `*addr == expected`，则 `*addr = desired` 并置 `ZF=1`；否则回填 `expected = *addr` | MCS 释放检查、无锁栈/队列/链表、自旋实现任意原子操作 | 共识数 = $\infty$（图灵完备的通用同步原语）；**存在 ABA 问题**（值从 A→B→A 时 CAS 无法察觉中间变化） |
| **Load-Linked / Store-Conditional (`LL/SC`)** | ARM `LDXR`/`STXR`、RISC-V `LR`/`SC`、MIPS `LL`/`SC` | `LL` 读值并设置缓存行保留标志；`SC` 仅在保留未被失效破坏时写入成功 | RISC 体系实现所有原子操作与无锁结构 | 完美契合精简指令集流水线；**天然免疫 ABA 问题**（任何中途写都会失效保留位）；但易受伪共享/中断导致的伪失败（Spurious Failure）影响 |

> **关键微架构差异**：x86 的 `lock cmpxchg` 是单条指令且隐含完整的全内存屏障（Full Memory Barrier，排空本地 Store Buffer）；而 ARM/RISC-V 的 `LL/SC` 允许在 `LL` 与 `SC` 之间插入少量寄存器算术指令，且需要显式选择 Acquire/Release 变体（如 `LDAXR`/`STLXR`）来控制内存序。由于 `LL/SC` 依赖本地缓存行粒度的 Reservation Monitor，在 `LL` 与 `SC` 之间严禁执行复杂访存、系统调用或长时间循环，否则极易因缓存行被驱逐或中断触发而永久活锁。

---

## 3. 自旋锁演进全景：缓存一致性流量数学推导

理解锁的演进，最好的方式是把总线（监听 MESI 协议）和目录互连上的每一条 `BusRd`、`BusRdX` 和 `Invalidate` 消息数清楚。

### 3.1 从 TS 锁到 TTS 锁：消除“持锁期写风暴”

![Slide 11：Test-and-Set 锁在三核上的缓存一致性流量时序图。P0 持有锁期间（橙色区域），P1 与 P2 的每次失败 T&S 都发出 BusRdX，不断抢占并失效锁所在缓存行，甚至将锁持有者 P0 缓存中的该行也反复失效](/assets/images/16_synchronization_s11.png)

观察 Slide 11 中 **TS 锁**的致命缺陷：
- 即使锁值已经是 `1`，`ts` 指令在硬件上依然是一条**写指令**，每次执行都必须向总线广播 `BusRdX` 获取 `M` 态独占权。
- 设临界区持续时间为 $T_c$，单次 `BusRdX` 事务耗时为 $t_{\text{bus}}$。在 P0 持锁期间，其余 $P-1$ 个核不断以最高速率向总线倾泻 `BusRdX`，总线利用率瞬间飙升至 100%。
- **灾难性的二次伤害（Slide 13）**：当 P0 执行临界区内的普通数据访问时，或者 P0 结束临界区准备执行 `st mem[addr], #0` 释放锁时，它发现自己缓存里的锁行早已被 P1/P2 失效，**连释放锁都必须排在 $P-1$ 个无效自旋 `BusRdX` 后面苦苦抢占总线**！随着 $P$ 增大，锁交接延迟呈超线性爆炸。

![Slide 14：理想锁性能评价五大维度（低延迟、低互连流量、可扩展性、低存储开销、公平性）及 TS 锁缺陷定位](/assets/images/16_synchronization_s14.png)

**TTS（Test-and-Test-and-Set）锁**通过增加内层只读自旋 `while (*lock != 0);` 实现了第一次质变：
- **持锁阶段**：$P-1$ 个等待核各发一次 `BusRd` 后，锁行以 **`S`（Shared）态**安静驻留在所有等待核的 L1 Cache 中。只要 P0 不释放锁，总线流量为 **$0$**！
- **释放瞬间（Thundering Herd / 惊群效应）**：
  1. 持锁核写 `*lock = 0`：发出 $1$ 次 `BusRdX`，向全部 $P-1$ 个等待核广播失效消息。
  2. 全体等待核读缺失：全部 $P-1$ 个核立即各自发出 `BusRd` 读取到 `0`（共 $P-1$ 次 `BusRd`）。
  3. 全体等待核同时抢锁：全部 $P-1$ 个核紧接着都跳出内层循环，**几乎同时发起 `test_and_set`**（共 $P-1$ 次 `BusRdX`）！
  4. 第 1 个抢到总线的核成功将锁置 `1`，并使其他 $P-2$ 个核的缓存行失效；但其余 $P-2$ 个核早已发射的 `BusRdX` 仍会依次夺取总线执行失败的 `T&S`（把锁行在各核之间像乒乓球一样来回踢 $P-2$ 次，每次踢走都产生失效）！
  5. 最后，这 $P-2$ 个失败者回到内层 `while (*lock != 0)`，各自再发一次 `BusRd` 把锁行重新拉回 `S` 态。

![Slide 17：Test-and-Test-and-Set 锁特性——每次锁释放对每个等待核产生一次失效（O(P) 次失效），若所有核均缓存该锁则总互连流量达 O(P²)，存储仍为单 int，但依旧无公平性](/assets/images/16_synchronization_s17.png)

我们来精确核算 TTS 锁的复杂度：
- **单次锁交接（Per-Handoff）总线事务数**：$1\ (\text{unlock } \text{BusRdX}) + (P-1)\ (\text{BusRd}) + (P-1)\ (\text{争抢 } \text{BusRdX}) + (P-2)\ (\text{回退重读 } \text{BusRd}) = 3P - 3 = O(P)$ 次总线事务（惊群风暴）。
- **为何 Slide 17 指出总互连流量可达 $O(P^2)$？**这里有两层等价的数学含义：
  1. **点对点/目录网络的单次交接消息数**：若系统采用非广播的点对点互连，单次 `BusRdX` 需要向至多 $O(P)$ 个共享副本发送失效消息；在释放瞬间 $P-1$ 个核轮番执行 `BusRdX`，若每次失效/探测涉及 $O(P)$ 个缓存副本，则单次锁交接的网络消息复杂度即达 $O(P^2)$。
  2. **$P$ 个核全部依次完成一次加解锁的总总线事务数**：第 $k$ 个核释放锁时剩余 $P-k$ 个等待核产生 $O(P-k)$ 次事务，总计 $\sum_{k=1}^{P} O(P - k) = O(P^2)$ 次总线事务！

### 3.2 六种主流自旋锁的一致性流量与工程特性全维对比表

| 锁实现 | 持锁期间流量 | 单次交接总线事务（Per Handoff） | 全部 $P$ 核依次过锁总流量 | 无竞争延迟 | 每锁存储开销（$L$ 个锁、$P$ 核） | 公平性 | 核心硬件瓶颈与工程权衡 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **Test-and-Set (`TS`)** | **持续无限 `BusRdX`** | 无界 / 持续饱和（至少 $\Omega(P)$） | **$O(P^2)$ 及以上持续 `BusRdX` 风暴** | 极低（1 次 `ts`） | $O(1)$（1 `int`） | 无（易饥饿） | 持锁期间打满总线，连解锁和临界区内部访存都被阻塞 |
| **Test-and-Test-and-Set (`TTS`)** | **$0$**（本地 `S` 态自旋） | **$O(P)$ 惊群**（$P-1$ 次 `BusRd` + $P-1$ 次 `BusRdX`） | **$O(P^2)$**（目录网络单次交接即可能达 $O(P^2)$ 消息） | 略高于 TS（读 + `ts`） | $O(1)$（1 `int`） | 无（易饥饿） | 释放瞬间全部等待者同时发起 `BusRdX` 争抢，引发严重惊群 |
| **TS/TTS + 指数退避（Backoff）** | 较低（按指数间隔探测） | 平均低于 TS/TTS，最坏仍非 $O(1)$ | 随退避参数改善，但无严格 $O(P)$ 上界 | 无竞争低；**有竞争高**（退避过头导致锁空转） | $O(1)$（1 `int`） | **极差（严重饥饿）** | 新到达线程初始退避短（`amount=1`），持续插队饿死老线程 |
| **Ticket Lock** | **$0$**（读 `now_serving` 命中 `S` 态） | **$O(P)$ 广播失效**（1 次 `BusRdX` + $P-1$ 次 `BusRd`，**无 `BusRdX` 惊群**） | **$O(P^2)$**（总读重载数 $\sum (P-k)$） | 很低（1 次 `xadd`） | $O(1)$（2 `int`） | **严格 FIFO** | 彻底消除解锁时的原子写争抢，但全体等待者共享 `now_serving` 缓存行，解锁仍全员失效重载 |
| **Array-Based Lock (Anderson)** | **$0$**（读各自独立缓存行 `status[i]`） | **$O(1)$**（仅失效唯一后继核的 1 条缓存行） | **$O(P)$** | 中等（需原子循环自增取模） | **$O(P)$ 缓存行/锁**（总计 $O(L \cdot P)$） | **严格 FIFO** | 完美实现 $O(1)$ 交接，但每个锁须预分配 $P \times 64\text{B}$，且 $P$ 须预先固定，海量锁时内存爆炸 |
| **MCS Queue Lock** | **$0$**（读线程本地私有 `mlock->state`） | **$O(1)$**（仅写 `mlock->next->state`，单播失效 1 核） | **$O(P)$** | 略高（入队 `swap` + 无竞争解锁 `CAS`） | **$O(1)$/锁 + $O(1)$/活跃线程**（总计 $O(L + P)$） | **严格 FIFO** | 兼得 $O(1)$ 交接流量、FIFO 公平、NUMA 本地自旋与紧凑存储；API 需传递节点 `mlock` |

<div class="callout" markdown="1">
**伪共享警告（Ticket Lock 与 Array Lock 的实战陷阱）**

1. **Ticket Lock 的字段隔离**：若 `next_ticket` 与 `now_serving` 落在同一条 64 字节缓存行内，则**新到达线程**执行 `atomic_increment(&next_ticket)` 时会顺带把所有正在自旋读取 `now_serving` 的老线程的缓存行全部失效！将二者填充到不同缓存行（Cache-Line Padding）可在高到达率场景下显著削减无谓失效。
2. **Array Lock 的 `padded_int`**：若 `status[P]` 不按缓存行大小（64 字节）对齐填充，连续 16 个 `int` 会挤在同一条缓存行里，解锁写 `status[next] = 0` 会一次性失效相邻十几个核的自旋行，使 $O(1)$ 交接退化回 $O(P)$ 伪共享风暴。
</div>

---

## 4. MCS 队列锁深度剖析：指针交接时序与隐蔽竞态窗口

MCS 锁（Mellor-Crummey & Scott, 1991）是可扩展自旋锁工程设计的巅峰之作，被广泛用于 Linux 内核 `qspinlock`（Queued Spinlock）的底层设计。理解 MCS 锁必须把**队列链表演化图**与**两条最容易写错的并发边界**彻底吃透。

### 4.1 MCS 链表队列交接可视化图解

假设三个线程 `T0`、`T1`、`T2` 依次调用 `AcquireQLock(&glock, &mlock_i)`，每个线程的 `mlock_i` 均分配在各自的线程栈（位于各自的本地 NUMA 节点与私有缓存行）中：

```text
[状态 0: 初始空闲]
  glock ──► NULL

[状态 1: T0 执行 atomic_swap(&glock, &m0)，返回 prev = NULL → T0 直接持锁]
  glock ──────────────────────┐
                              ▼
                     ┌─────────────────┐
                     │ m0 (T0 持锁中)   │
                     │ state: UNLOCKED │
                     │ next : NULL     │
                     └─────────────────┘

[状态 2: T1、T2 依次入队，形成 FIFO 链表，各自在本地私有缓存行自旋]
  glock ───────────────────────────────────────────────────────────────┐
                                                                       ▼
  ┌─────────────────┐        ┌───────────────────┐        ┌───────────────────┐
  │ m0 (T0 持锁中)   │        │ m1 (T1 本地自旋)   │        │ m2 (T2 本地自旋)   │
  │ state: UNLOCKED │  next  │ state: LOCKED ◄─┐ │  next  │ state: LOCKED ◄─┐ │
  │ next ───────────┼───────►│ next ───────────┼─┼───────►│ next : NULL     │ │
  └─────────────────┘        └─────────────────┘ │        └─────────────────┘ │
                                   ▲             │              ▲             │
                                   └─ T1 仅读 m1 ─┘              └─ T2 仅读 m2 ─┘
                                     (L1 Cache 命中)               (L1 Cache 命中)

[状态 3: T0 释放锁 — 发现 m0->next == m1 ≠ NULL，执行 m1->state = UNLOCKED]
  • 互连上仅产生 1 次定向写失效（仅失效 T1 的 m1 缓存行，T2 的 m2 纹丝不动！）
  • T1 观测到 m1->state == UNLOCKED 立即进入临界区；T0 随即回收自己的栈变量 m0。
```

### 4.2 MCS 锁中最精妙的两大并发不变量

对照 Slide 22 的伪代码（将 `ATOMIC()` 显式写作 `prev = atomic_swap(glock, mlock)`）：

```c
// 入队核心片段
mlock->next  = NULL;
mlock->state = UNLOCKED;
prev = atomic_swap(glock, mlock);   // (1) 原子抢占队尾
if (prev == NULL) return;           // 队列原为空，直接持锁返回
mlock->state = LOCKED;              // (2) 必须在链接 prev->next 之前置 LOCKED！
prev->next = mlock;                 // (3) 公开自己给前驱（弱内存序需 Release 语义）
while (mlock->state == LOCKED) ;    // (4) 仅在本地缓存行自旋（需 Acquire 语义）
```

**不变量 1：为什么 `(2) mlock->state = LOCKED` 绝对不能放到 `(3) prev->next = mlock` 之后？**
- 一旦执行 `(3) prev->next = mlock`，前驱线程 `prev` 在 `ReleaseQLock` 中就可以立刻看到 `prev->next != NULL`，并马上执行 `prev->next->state = UNLOCKED` 将锁交接给当前线程。
- 如果 `(2)` 排在 `(3)` 后面，就会出现致命的**唤醒丢失（Lost Wakeup）**：前驱刚写入 `mlock->state = UNLOCKED`，当前线程紧接着执行 `mlock->state = LOCKED` 把它覆盖掉，导致当前线程在 `(4)` 永久死锁！
- **进一步优化**：实际上在 `(1) atomic_swap` 之前直接初始化 `mlock->state = LOCKED` 同样正确且更干净（若 `prev == NULL` 则直接返回根本不检查 `state`）。

**不变量 2：`ReleaseQLock` 里的 `do ... while (1)` 循环究竟在等什么？**
看 Slide 22 的释放代码：

```c
ReleaseQLock(*glock, *mlock) {
    do {
        if (mlock->next == NULL) {
            x = CMPXCHG(glock, mlock, NULL);  // (A) 尝试原子将队尾复原为 NULL
            if (x == mlock) return;           // 确实无人排队，安全释放！
        } else {
            mlock->next->state = UNLOCKED;    // (B) 定向唤醒后继者，O(1) 流量！
            return;
        }
    } while (1);
}
```

这里隐藏着多核并发中最经典的**瞬态半链接窗口（Transient Unlinked Window）**：
1. 时刻 $t_1$：线程 `T1` 刚刚执行完 `(1) prev = atomic_swap(glock, m1)`，此时 `*glock` 已经指向 `m1`（不再等于 `m0`），但 `T1` **尚未执行到 `(3) m0->next = m1`**！
2. 时刻 $t_2$：持锁者 `T0` 调用 `ReleaseQLock`。它检查 `m0->next`，发现此时仍为 `NULL`！
3. 时刻 $t_3$：`T0` 执行 `(A) CMPXCHG(glock, m0, NULL)`。由于 `*glock` 已是 `m1 != m0`，**`CMPXCHG` 必然失败**（返回 `x = m1`），从而避免误将 `*glock` 覆盖为 `NULL` 导致把 `T1` 弄丢！
4. 时刻 $t_4$：`T0` 既然知道 `*glock != m0`，就百分百确定**必有一个后继者正在赶来写入 `m0->next` 的路上**！于是 `T0` 在 `do ... while (1)` 中短暂自旋（通常仅几条指令时间），直到 `T1` 完成 `m0->next = m1` 后，下一轮循环进入 `else` 分支执行 `(B) m0->next->state = UNLOCKED` 完成 $O(1)$ 交接！

---

## 5. 屏障（Barrier）的正确性证明与拓扑扩展

### 5.1 严格证明：为什么朴素集中式屏障（Slide 24）必然死锁？

回顾 Slide 24 存在缺陷的集中式屏障逻辑：首位到达者（`counter == 0`）将 `flag = 0`，末位到达者（`num_arrived == P`）将 `counter = 0; flag = 1;`，其余线程自旋等待 `while (flag == 0);`。

下面构造一个仅有 2 个线程（`T0`, `T1`，$P=2$）执行连续两次屏障 `Barrier(b, 2); work(); Barrier(b, 2);` 的**确定性死锁调度轨迹**：

| 逻辑时刻 | 线程 `T0` 动作 | 线程 `T1` 动作 | `b->counter` | `b->flag` | 系统状态 |
| :---: | :--- | :--- | :---: | :---: | :--- |
| $t_1$ | 进入 Barrier #1：看到 `counter==0`，设 `flag=0`，`++counter` 得 `1`，解锁后进入 `while(flag==0)` | 尚未到达 Barrier #1 | `1` | `0` | `T0` 在 Barrier #1 等待 |
| $t_2$ | （此时 `T0` 被调度延迟或尚未观测到更新） | 进入 Barrier #1：`++counter` 得 `2 == P`，解锁后执行 `counter=0; flag=1;`，退出 Barrier #1 | `0` | `1` | Barrier #1 已释放，但 `T0` 尚未读到 `flag==1` |
| $t_3$ | 仍停留在 Barrier #1 的 `while(flag==0)` 判断前 | 快速完成 `work()`，**进入 Barrier #2**：加锁，看到 `counter==0`，于是执行 **`b->flag = 0`**！随后 `++counter` 得 `1`，解锁进入 Barrier #2 的 `while(flag==0)` | `1` | **`0`** | **`T1` 在 Barrier #2 覆写了 `T0` 尚未消费的释放信号！** |
| $t_4$ | 在 Barrier #1 读取 `b->flag`，读到 **`0`**，继续死等！ | 在 Barrier #2 读取 `b->flag`，读到 **`0`**，继续死等！ | `1` | `0` | **永久死锁（Deadlock）** |

**缺陷本质**：单一极性的 `flag`（永远用 `0` 表示“等待”、用 `1` 表示“释放”）无法区分**第 $k$ 轮屏障的释放状态**与**第 $k+1$ 轮屏障的等待状态**，导致跨轮次的状态污染。

<div class="callout" markdown="1">
**工程排查：Slide 25 双计数器方案的隐患与高昂代价**

Slide 25 引入 `leave_counter` 试图在清零 `flag` 前等待所有线程离开上一轮屏障，这虽然揭示了“隔离两轮屏障生命周期”的思路，但存在两大工程缺陷：
1. **双倍锁争用与双自旋**：每个线程退出时必须再次获取全局锁递增 `leave_counter`，直接把锁争用翻倍。
2. **细微竞态漏洞**：若两个快线程 `T1`、`T2` 先后进入 Barrier #2 且均看到 `arrive_counter == 0`、`leave_counter != P`，它们先后执行 `unlock(lock); while (leave_counter != P);`。当 `leave_counter` 达到 `P` 后，`T1` 先抢到锁清 `flag = 0` 并推进整个 Barrier #2 甚至完成释放（`flag = 1`），此时若才刚醒来的 `T2` 抢到锁继续执行 `b->flag = 0`，将再次破坏 `flag`！正确做法是改用 `while` 重检条件，或直接采用下方无懈可击的**感应反转屏障**。
</div>

### 5.2 感应反转屏障（Sense-Reversing Barrier）正确性证明

Slide 26 的感应反转屏障为每个线程维护私有变量 `local_sense`（初始为 `0`），共享初始值 `b->flag = 0`、`b->counter = 0`。每轮屏障 $k = 1, 2, 3, \dots$ 对应的期望极性为 $s_k = k \bmod 2 \in \{1, 0\}$：

- **第 1 轮（$k=1$）**：所有线程将 `local_sense` 翻转为 `1`，等待 `b->flag == 1`。第 $P$ 个到达者将 `b->counter = 0` 后置 `b->flag = 1`。
- **第 2 轮（$k=2$）**：即使快线程 `T1` 立刻进入第 2 轮，它只是将自己的私有 `local_sense` 翻转为 `0`，然后递增 `b->counter`（由 `0` 变 `1`）并在 `while (b->flag != 0)` 上自旋——**它完全不会修改 `b->flag`（此时仍为 `1`）**！
- **归纳不变量（Safety Invariant）**：在所有 $P$ 个线程全部观测到 `b->flag == s_k` 并离开第 $k$ 轮屏障之前，进入第 $k+1$ 轮屏障的线程数严格满足 $n_{k+1} \le P - 1 < P$。因此，**绝不可能有任何线程在第 $k+1$ 轮触发 `num_arrived == P` 并改写 `b->flag`**！只有当最后一个慢线程离开第 $k$ 轮并抵达第 $k+1$ 轮（成为第 $P$ 个到达者）时，`b->flag` 才会被翻转为 $s_{k+1} = 1 - s_k$。

> **关键顺序约束（弱内存序必考点）**：在末位线程分支中：
> ```c
> b->counter = 0;          // 必须先清零 counter
> memory_fence_release();  // 防止 CPU/编译器将两句写重排！
> b->flag = local_sense;   // 释放信号必须最后可见
> ```
> 若 `b->flag = local_sense` 被乱序排到 `b->counter = 0` 之前生效，则被唤醒的快线程可能冲入下一轮屏障并递增 `b->counter`，紧接着又被迟到的 `b->counter = 0` 抹除计数，导致下一轮屏障永远少算一个人而死锁！

### 5.3 突破 $O(P)$ 串行墙：组合树屏障与散布屏障可视化对比

在拥有 $P$ 个处理器的非总线并行互连（如 2D Mesh/Torus/Fat-Tree）上，集中式屏障将所有 $P$ 个线程串行化于同一个计数器锁，导致关键路径延迟（Span）为 $O(P)$。下面对比两种经典的 $O(\log P)$ 可扩展屏障：

```text
【方案 A：组合树屏障（Combining Tree Barrier，以 8 核二叉树为例）】

       上升汇聚阶段（Span = lg P = 3 步）               下降唤醒阶段（Span = lg P = 3 步）
                 [Root: cnt=2]                                   [Root: flag=s]
                  ▲         ▲                                     │          │
             ┌────┘         └────┐                           ┌────▼────┐┌────▼────┐
         [Node A]             [Node B]                    [Node A:s]    [Node B:s]
          ▲    ▲               ▲    ▲                      │      │      │      │
       ┌──┘    └──┐         ┌──┘    └──┐                ┌──▼──┐┌──▼──┐┌──▼──┐┌──▼──┐
     [N0]       [N1]      [N2]       [N3]             [N0:s] [N1:s] [N2:s] [N3:s]
     ▲  ▲       ▲  ▲      ▲  ▲       ▲  ▲              │  │   │  │   │  │   │  │
    P0  P1     P2  P3    P4  P5     P6  P7            P0 P1  P2 P3  P4 P5  P6 P7

  • 每个内部节点仅承受 k 个子节点竞争（k=2 时局部锁几乎无争用）；
  • 仅该节点第 k 个到达者向父节点递归递增；总通信消息数 = O(P)，关键路径延迟 = 2·log_k(P)。


【方案 B：散布屏障（Dissemination Barrier，以 P=8 为例，仅需 ⌈log₂ 8⌉ = 3 轮）】

  Round 0 (stride = 2⁰ = 1):  Pi 通知 P(i+1 mod 8)    [例: P0→P1, P1→P2, ..., P7→P0]
  Round 1 (stride = 2¹ = 2):  Pi 通知 P(i+2 mod 8)    [例: P0→P2, P1→P3, ..., P7→P1]
  Round 2 (stride = 2² = 4):  Pi 通知 P(i+4 mod 8)    [例: P0→P4, P1→P5, ..., P7→P3]

  经过 Round 0 后，P0 已知 {P0, P7} 到达；
  经过 Round 1 后，P0 收到 P6 信号（P6 已涵盖 {P6, P5}），故 P0 已知 {P0, P7, P6, P5} 到达；
  经过 Round 2 后，P0 收到 P4 信号（P4 已涵盖 {P4, P3, P2, P1}），故 P0 确知全体 8 核均已到达！
```

**三种屏障的体系结构对比表**：

| 屏障类型 | 关键路径延迟（Span） | 总互连消息数 | 是否有共享热点 | 自旋内存局部性 | 适用互连拓扑 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **感应反转集中式屏障** | $O(P)$（单锁串行） | $O(P)$（含广播失效） | 极高（单锁 + 单 `flag`） | 所有核共享 `flag` | 小规模共享总线（$P \le 8$） |
| **组合树屏障（$k$ 叉树）** | $O(\log_k P)$（上升+下降约 $2\log_k P$） | $O(P)$ | 低（分散至各级树节点） | 子树共享父节点 `flag` | 大规模目录/Mesh/Fat-Tree（网络带宽受限时优） |
| **散布屏障（Dissemination）** | **$\lceil \log_2 P \rceil$**（无下降阶段，延迟约减半） | $O(P \log P)$ | **无（全对称点对点）** | **极佳**（每核仅自旋本地私有标志数组） | 大规模分布式共享内存 / NUMA / 高对分带宽互连 |

---

## 6. 衔接下一讲：为什么锁并非终点？

![Slide 29：课程衔接预告——针对低竞争共享变量的乐观并发思路，若省去加锁并在中途发生并发冲突该如何检测与回滚？](/assets/images/16_synchronization_s29.png)

即便 MCS 锁已将锁交接流量压低至理论下界 $O(1)$，基于锁的悲观并发控制（Pessimistic Concurrency Control）仍面临三大固有结构性局限：
1. **锁护航（Lock Convoy）与持有者抢占**：一旦持锁线程被操作系统抢占或发生缺页异常，整条 MCS 队列中的所有后续线程全部被迫停摆。
2. **不可组合性（Non-Composability）**：两个各自线程安全的加锁数据结构无法通过简单调用组合成一个原子事务（易引发锁序死锁）。
3. **低竞争下的无谓开销**：即使冲突概率低于 $0.1\%$，悲观锁每次仍须付出原子指令与内存屏障代价。

这正是后续两讲——**L17 无锁数据结构（Lock-Free）**与 **L18 事务内存（Transactional Memory）**要攻克的终极命题。

---

## 7. 深度推导与架构师自测题

{% details 思考题 1：分别用 x86 `lock cmpxchg` 与 RISC `LL/SC` 实现 `test_and_set` 与 `fetch_and_add`，并对比其微观行为 %}
**题目**：
1. 给出使用 x86 `lock cmpxchg` 实现原子 `test_and_set(int* addr)`（Slide 21 自测题）和原子 `fetch_and_add(int* addr, int delta)` 的汇编或伪代码逻辑。
2. 给出使用 RISC `LL/SC` 实现原子 `fetch_and_add(int* addr, int delta)` 的汇编序列，并说明为何高竞争下 `LL/SC` 容易发生“活锁/伪失败”？

**完整推导与解答**：

1. **基于 x86 `lock cmpxchg` 的实现**：
   - **原子 `test_and_set(addr)`**：只需将期望旧值 `EAX` 设为 `0`，目标新值 `ECX` 设为 `1`，执行一次 `lock cmpxchg`（无需循环！）：
     ```asm
     ; 输入: RDI = addr, 输出: EAX = 旧值 (0 表示抢锁成功, 1 表示已被占用)
     mov  eax, 0
     mov  ecx, 1
     lock cmpxchg [rdi], ecx
     ; 若 [rdi] == 0: 原子写入 1, ZF=1, EAX 仍为 0 (成功!)
     ; 若 [rdi] == 1: 内存不变,   ZF=0, EAX 被硬件载入 1 (失败!)
     ```
     注意：当锁已被占用（`[rdi] == 1`）时，现代 x86 的 `lock cmpxchg` 仍需要以 `M` 态独占获取该缓存行（产生 `BusRdX`），因此若直接用于紧循环，其流量特征与朴素 TS 锁一致。
   - **原子 `fetch_and_add(addr, delta)`**（当没有 `lock xadd` 时用 CAS 模拟）：
     ```c
     int fetch_and_add_cas(int* addr, int delta) {
         int old_val, new_val;
         do {
             old_val = *addr;
             new_val = old_val + delta;
         } while (!CAS(addr, old_val, new_val));
         return old_val;
     }
     ```

2. **基于 RISC `LL/SC` 的 `fetch_and_add` 实现**：
   ```asm
   ; R1 = addr, R2 = delta, 返回 R0 = old_val
   retry:
       LL   R0, 0(R1)        ; 加载旧值，并在本地缓存行建立 Reservation
       ADD  R3, R0, R2       ; 计算新值
       SC   R3, 0(R1)        ; 尝试条件写回，成功则 R3=1，失败则 R3=0
       BEQZ R3, retry        ; 若失败则重试
   ```
   - **伪失败（Spurious Failure）与活锁分析**：`LL/SC` 的硬件保留粒度通常是**一整条缓存行（64 字节）**而非单个字。若其他核心修改了**同一缓存行内的无关变量（伪共享）**，或者发生时钟中断/缓存行被容量驱逐，都会清空保留寄存器使 `SC` 失败。在高竞争下，若 $P$ 个核同时执行 `LL` 后发起 `SC`，第一个成功者的 `BusRdX` 会同时摧毁其余 $P-1$ 个核的保留位，迫使它们全部重跑循环；甚至在某些弱实现上，如果 `LL` 内部就请求独占权，还可能出现两核相互失效对方保留位而双双失败的活锁（因此商用芯片如 ARM/RISC-V 会为 `LL/SC` 保留位提供短时间防抢占窗口，并在 ARMv8.1 LSE / RISC-V Zacas 中引入单指令 `LDADD`/`CAS`）。
{% enddetails %}

{% details 思考题 2：量化对比 $P=16$ 核下 `TTS`、`Ticket Lock` 与 `MCS Lock` 的单次交接总线事务与延迟 %}
**题目**：假设某 16 核共享总线多处理器采用写失效 MESI 协议，所有 $P = 16$ 个核当前都在竞争同一把锁（1 个核持锁，15 个核正在自旋等待）。忽略临界区内部访存，仅统计**从持锁核开始释放锁，到下一个成功核进入临界区且所有其余失败者恢复静默自旋为止**，以下三种锁分别在总线上引发多少次事务（细分 `BusRdX` 与 `BusRd`）？
1. `TTS` 锁（最坏情况：全部 15 个等待核同时观测到 `0` 并发起 `T&S`）；
2. `Ticket Lock`（假设 `next_ticket` 与 `now_serving` 位于不同缓存行，且交接瞬间无新线程到达）；
3. `MCS Lock`（队列中已有 15 个等待者，且释放者的 `next` 指针已经链接完毕）。

**完整推导与解答**：

1. **`TTS` 锁（$P=16$，15 个等待核）**：
   - 释放核写 `*lock = 0`：需 **$1$ 次 `BusRdX`**（广播失效全部 15 个等待核的 `S` 副本）。
   - 15 个等待核全部发生读缺失，加载新值 `0`：**$15$ 次 `BusRd`**。
   - 15 个等待核均看到 `0`，全部发起 `test_and_set`：**$15$ 次 `BusRdX`**（第 1 个成功置 `1`，其余 14 个依次夺取总线执行失败的 `T&S` 并相互失效）。
   - 14 个失败者回到内层 `while (*lock != 0)`，除最后一个拿到 `M` 态的失败者外，其余至少 $13$ 个失败核需重新加载缓存行进入 `S` 态：**$13$（或至多 $14$）次 `BusRd`**。
   - **合计**：$16$ 次 `BusRdX` + $28\text{--}29$ 次 `BusRd` $\approx \mathbf{44\text{--}45}$ **次总线事务**！随着 $P$ 增大按 $3P - 3 = O(P)$ 线性膨胀，且包含高达 $P$ 次破坏性的 `BusRdX` 写风暴。

2. **`Ticket Lock`（$P=16$，15 个等待核）**：
   - 释放核执行 `now_serving++`：**$1$ 次 `BusRdX`**（失效全部 15 个等待核的 `now_serving` 副本）。
   - 15 个等待核全部发生读缺失，重新读取 `now_serving`：**$15$ 次 `BusRd`**。
   - 恰好 1 个核发现 `my_ticket == now_serving`，直接进入临界区（**$0$ 次额外 `BusRdX`**）；其余 14 个核保留在 `S` 态静默等待。
   - **合计**：$1$ 次 `BusRdX` + $15$ 次 `BusRd` $= \mathbf{16}$ **次总线事务**（严格等于 $P$，消除了全部争抢写风暴，但仍有 $P-1$ 次广播读重载）。

3. **`MCS Lock`（$P=16$，队列中 15 个等待核）**：
   - 释放核执行 `mlock->next->state = UNLOCKED`：**$1$ 次 `BusRdX`**（仅失效唯一后继核本地私有节点 `next` 的那 1 条缓存行；其余 14 个等待核的私有缓存行零受扰！）。
   - 唯一后继核读取到 `state == UNLOCKED`：**$1$ 次 `BusRd`**（直接从释放核 Cache-to-Cache 转发）。
   - **合计**：$1$ 次 `BusRdX` + $1$ 次 `BusRd` $= \mathbf{2}$ **次总线事务**（严格 **$O(1)$**，与核数 $P$ 完全无关！即使扩展到 $P = 256$ 核，单次交接仍只需 2 次事务）。
{% enddetails %}

{% details 思考题 3：追踪 MCS 释放竞态窗口与感应反转屏障的弱内存序故障 %}
**题目**：
1. 在 Slide 22 的 MCS 锁 `AcquireQLock` 中，如果工程师不小心把这两行写反：
   ```c
   prev->next = mlock;      // (误放在前)
   mlock->state = LOCKED;   // (误放在后)
   ```
   请给出一个两线程（`T0`、`T1`）的具体交错执行序列，证明该改动会导致永久死锁。
2. 在 Slide 26 的感应反转屏障中，如果在 ARMv8 / RISC-V 这类弱内存序处理器上未加任何内存屏障，以下末位线程代码会发生什么故障？
   ```c
   b->counter = 0;
   b->flag = local_sense;
   ```
   应当在何处插入何种内存语义（Acquire / Release）才能保证既正确又高效？

**完整推导与解答**：

1. **MCS 写反导致的死锁轨迹（Lost Wakeup）**：
   - $t_1$：`T0` 持有锁（`*glock == m0`, `m0->next == NULL`）。
   - $t_2$：`T1` 调用 `AcquireQLock`，完成 `prev = atomic_swap(glock, m1)`，得到 `prev = m0`，`*glock` 变为 `m1`。
   - $t_3$：`T1` 先执行 `m0->next = m1;`。此时 `m1->state` 尚未置 `LOCKED`（仍为 `UNLOCKED`）。
   - $t_4$：`T0` 恰好此时调用 `ReleaseQLock`，检测到 `m0->next == m1 != NULL`，立即执行 **`m1->state = UNLOCKED;`** 并退出释放锁！
   - $t_5$：`T1` 恢复执行下一句 **`m1->state = LOCKED;`**，把刚刚 `T0` 写入的 `UNLOCKED` 覆盖抹掉！
   - $t_6$：`T1` 进入 `while (m1->state == LOCKED);`，由于 `T0` 早已离开且再无任何前驱会写 `m1->state`，`T1` 陷入永久死锁，连带之后所有排队在 `m1` 身后的线程全部死锁！

2. **感应反转屏障在弱内存序下的重排故障与最小内存序修复**：
   - **故障一（清零被推迟）**：若硬件或编译器将 `b->flag = local_sense` 重排到 `b->counter = 0` 之前对其他核心可见，快线程 `T1` 观测到新 `flag` 后立刻退出第 $k$ 轮并进入第 $k+1$ 轮，将 `b->counter` 加 1；随后末位线程延迟生效的 `b->counter = 0` 把 `T1` 的计数清零，导致第 $k+1$ 轮最多只能计到 $P-1$，全体死锁！
   - **故障二（临界区数据可见性违背）**：屏障的语义要求**所有线程在屏障前（第 $k$ 阶段）对共享数据的修改，必须对所有线程在屏障后（第 $k+1$ 阶段）可见**。若 `b->flag = local_sense` 没有 **Release** 语义，或 `while (b->flag != local_sense)` 没有 **Acquire** 语义，则屏障后的读指令可能乱序提前到屏障前执行，读到旧数据！
   - **最小高效修复方案**：
     - 对计数器的更新与锁的获取/释放保证 Acquire-Release 配对（确保所有非末位线程屏障前的写操作 Happens-Before 末位线程观察到 `num_arrived == p`）；
     - 末位线程将 `b->counter = 0;` 放在释放前，并对 `b->flag` 执行 **Store-Release**（`atomic_store_explicit(&b->flag, local_sense, memory_order_release)`），阻止 `b->counter = 0` 及所有屏障前访存越过 `flag` 向下重排；
     - 等待线程对 `b->flag` 执行 **Load-Acquire**（`while (atomic_load_explicit(&b->flag, memory_order_acquire) != local_sense);`），阻止屏障后所有读写越过自旋循环向上重排。
{% enddetails %}
