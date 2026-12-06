在多核并行系统中，同步原语绝非应用层“几行循环代码”那么简单——**同步本质上是对缓存一致性协议与片上互连网络带宽的极限压测**。本精学导读站在模块 II（[Lecture 10 监听协议](../10_cachecoherence/) → [Lecture 11 目录协议](../11_directorycoherence/) → [Lecture 12 监听微架构实现](../12_snoopimpl/) → [Lecture 15 片上互连网络](../15_interconnects/) → **Lecture 16 同步原语** → [Lecture 17 无锁数据结构](../17_lockfree/) / [Lecture 18 事务内存](../18_transactionalmem/)）的交汇枢纽，从第一性原理打通硬件原子指令微架构、六代自旋锁的一致性流量数学推导、MCS 队列锁指针交接竞态、集中式屏障死锁证明以及 $O(\log P)$ 拓扑并行屏障设计。

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">维度 1 · 同步三阶段与硬件基石</div>
    <p>从纯软件 Dekker 互斥的局限切入，拆解同步事件的获取、等待、释放三阶段，厘清忙等与阻塞的延迟边界及 Cache Locking、CAS、LL/SC 微架构。</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">维度 2 · 一致性流量演进与量化</div>
    <p>逐条核算 BusRd 与 BusRdX 事务：见证锁交接流量如何从 TS 锁的无限写风暴、TTS 锁的惊群，一路压低至 Ticket、Array 与 MCS 锁的 O(1) 理论下界。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">维度 3 · 队列交接与隐蔽竞态</div>
    <p>吃透 MCS 链表锁的两条并发生命线：入队时的唤醒丢失防线与释放时的瞬态半链接窗口，理解工业界 Linux qspinlock 的设计精髓。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">维度 4 · 屏障正确性与拓扑扩展</div>
    <p>用反例轨迹证明朴素集中式屏障为何必然死锁，建立感应反转的归纳不变量与弱内存序屏障，再借组合树与散布拓扑将 O(P) 串行延迟压缩至 O(log P)。</p>
  </div>
</div>

---

## 一、核心脉络与第一性原理直觉

### 1.1 同步原语全景地图与三阶段解剖

早在上世纪 60 年代，计算机科学家就曾试图仅靠普通内存读写实现互斥——典型代表是 Slide 2 展示的 **Dekker 算法**（Dekker's Algorithm）：两个进程借助共享意图数组 `wants_to_enter[2]` 与轮转变量 `turn` 互相礼让，在严格顺序一致性（Sequential Consistency）机器上无需任何专用硬件指令即可保证两进程互斥。

然而在现代多核处理器上，纯软件互斥方案几乎毫无工程实用价值：
1. **可扩展性崩塌**：推广到 $P$ 个处理器（如 Peterson/Bakery 变体）时，每次加锁需要线性扫描其他线程标志，延迟与缓存一致性流量急剧膨胀；
2. **弱内存序失效**：现代乱序 CPU 配备了 Store Buffer（详见 [Lecture 20 内存一致性模型](../20_consistency/)），会将 `wants_to_enter[0] = true` 与后续对 `wants_to_enter[1]` 的读操作重排（Store-Load Reordering），导致双核同时闯入临界区，除非插入昂贵的全内存屏障；
3. **硬件指令已普及**：现代 ISA 均原生提供硬件原子读-改-写（Read-Modify-Write, RMW）原语，既简洁又直接与缓存一致性控制器深度协同。

按照同步语义与硬件职责，本讲将共享内存同步原语划分为两大阵营（Slide 3），且任何一次同步事件都可被统一拆解为**三个正交阶段**（Slide 4）：

| 原语类别 | 典型代表 | 同步目标 | 核心阶段映射（Acquire → Wait → Release） |
| :--- | :--- | :--- | :--- |
| **互斥原语**（Mutual Exclusion） | 自旋锁、互斥锁、原子算术（`atomic_add`）、事务内存 | 任意时刻至多一个线程访问临界区或修改共享状态 | **获取**（尝试声明资源所有权）→ **等待**（失败后自旋或阻塞）→ **释放**（交出所有权并通知后继） |
| **事件通知原语**（Event Signaling） | 屏障（Barrier）、条件标志（Flags） | 协调多线程之间的执行进度与先后依赖（如迭代步对齐） | **获取**（登记到达计数）→ **等待**（自旋或休眠直至条件满足）→ **释放**（末位到达者广播/树形唤醒全员） |

### 1.2 忙等待 vs 阻塞：延迟量级边界与核心误区辨析

在操作系统课程中，我们常被教导“忙等待（Busy Waiting / Spinning）浪费 CPU，应该使用阻塞式互斥锁（Blocking Mutex）”。但在并行计算机体系结构语境下，这一结论必须回到**定量延迟边界**重新审视（Slides 5–7）：

设线程预期等待锁释放的时间为 $T_{\text{wait}}$，操作系统执行一次“主动挂起 + 后续唤醒重新调度”的往返开销为 $2 T_{\text{ctx}}$：

- **阻塞同步成本**（如 `pthread_mutex_lock` 发生竞争陷入内核）：包含用户态/内核态切换（System Call）、调度器操作等待队列、寄存器与上下文保存/恢复、TLB 与 L1/L2 缓存冷启动重新预热，单次往返开销通常在 **$2\text{--}20\ \mu\text{s}$**（约 $6\times 10^3 \sim 6\times 10^4$ 个时钟周期）。
- **忙等待同步成本**（如 `pthread_spin_lock`、`OSSpinLockLock`）：无需陷入内核，线程紧盯本地缓存行，锁一旦释放仅需数十至数百纳秒（**$10\text{--}200\ \text{ns}$**）即可完成交接并维持温热的私有缓存状态。

因此，当同时满足以下两个系统前提时，**忙等待显著优于阻塞**：
1. **短等待边界**：调度切换开销远大于预期等待时间，即 $T_{\text{wait}} \ll 2 T_{\text{ctx}}$；
2. **无过度订阅**（No Oversubscription）：高性能并行计算程序通常将活跃工作线程数严格绑定为物理核心数，处理器上并没有其他等待调度的就绪任务需要抢占该核。

<div class="callout" markdown="1">
<strong>高频概念辨析 · 不要混淆“过度订阅”与“多线程延迟隐藏”（Slide 7）</strong>

讲义特别提醒：避免过度订阅是指不要在 $P$ 个物理核上塞入远超 $P$ 个 CPU 密集型进程让 OS 频繁时间片轮转（否则若持锁线程恰好被 OS 抢占换出，其他核上的自旋线程就会空烧整个时间片，引发灾难性的 **锁持有者抢占问题** Lock Holder Preemption）。但这与 [Lecture 03 硬件多线程](../03_basicarch/) 和 [Lecture 05 GPU SIMT](../05_cuda_programming/) 中利用**同一程序内的多线程交错执行来隐藏长访存延迟**（如 SMT 超线程或 GPU 多 Warp 驻留）是两回事——后者由硬件零周期切换，旨在填满内存等待气泡，而 OS 级阻塞切换代价高出三个数量级。工业界主流锁（如 Linux `futex` 自适应互斥锁）采用**混合策略**：先短时自旋（通常自旋约 $T_{\text{ctx}}$ 量级，竞争分析证明这可达到 $2$-competitive 竞争比），超时后再陷入内核睡眠。
</div>

### 1.3 第一性原理：同步设计的三条铁律

回顾 [Lecture 10 监听协议](../10_cachecoherence/) 与 [Lecture 11 目录协议](../11_directorycoherence/) 的核心代价模型：在写失效（Write-Invalidate）MESI 系统中，**本地缓存命中读（`S`/`E`/`M` 态）的互连流量严格为 $0$**，仅耗费 1–4 周期；而一次请求独占权的写事务（`BusRdX` / `GetM`）则会触发跨核失效广播或目录多跳通信，消耗数十至数百周期并挤占全局稀缺互连带宽。

<div class="intuition-box" markdown="1">
<div class="box-label">第一性原理直觉 · 高性能同步原语的三条黄金法则</div>

在共享内存多处理器上，设计一切高性能锁与屏障的本质都可以收束为三条物理铁律：

1. **等待期间零写流量**：正在等待的处理器必须安静地自旋读取本地处于 `S`（或私有 `E/M`）态的缓存行，绝不能在未获授权时向互连网络持续发射 `BusRdX`。
2. **交接瞬间定向唤醒**：锁释放时，理想情况是只写一个由**唯一后继核**私有的缓存行，使互连流量收敛到理论下界 $O(1)$，避免一次释放惊醒全部 $P-1$ 个等待核造成 $O(P)$ 重载甚至 $O(P^2)$ 争抢风暴。
3. **拓扑并行化消除串行热点**：对于需要全体 $P$ 核汇合的屏障，在 2D Mesh、Torus 或 Fat-Tree 等高对分带宽非总线互连上，必须打破单计数器串行瓶颈，通过树形汇聚或对称散布把关键路径延迟（Span）从 $O(P)$ 压缩至 $O(\log P)$。
</div>

---

## 二、硬件原子原语微架构：从数据竞争到 Cache Locking

### 2.1 朴素加载-比较-存储锁为何必然崩塌

如果只用普通访存指令构造一把锁（Slide 9），代码看似直观：

```asm
lock:
    ld   R0, mem[addr]    ; 1. 读取锁变量到寄存器 R0
    cmp  R0, #0           ; 2. 检查锁是否空闲
    bnz  lock             ; 3. 若非 0 则继续自旋
    st   mem[addr], #1    ; 4. 尝试占锁写 1
    ...                   ; 临界区
unlock:
    st   mem[addr], #0    ; 释放锁写 0
```

其致命漏洞在于 `LOAD` → `TEST` → `STORE` 是三条独立指令，缓存一致性协议只保证**单条访存**的原子可见性，却允许其他核在 `ld` 与 `st` 之间切入：
- 时刻 $t_1$：`P0` 执行 `ld`，以 `S` 态读得 `0`；
- 时刻 $t_2$：`P1` 执行 `ld`，同样以 `S` 态读得 `0`；
- 时刻 $t_3$：`P0` 执行 `st #1` 进入临界区；
- 时刻 $t_4$：`P1` 执行 `st #1` **同时进入临界区**，互斥彻底失效！

要彻底封死这段竞态窗口，ISA 必须提供**硬件原子读-改-写**（Atomic RMW）指令。最经典的起步原语是 **Test-and-Set**（`ts`，Slide 10）：单条指令原子地将 `mem[addr]` 的旧值读入 `R0`，并在其为 `0` 时（或无条件地）将其置为 `1`：

```asm
lock:
    ts   R0, mem[addr]    ; 原子读旧值入 R0，并置内存为 1
    bnz  R0, lock         ; 若旧值非 0，说明锁已被占用，继续重试
    ...                   ; 若旧值为 0，成功获得锁！
unlock:
    st   mem[addr], #0    ; 普通写 0 释放锁（弱内存序需配 Release 语义）
```

### 2.2 现代 CPU 如何实现单条原子指令：Cache Locking 与 Split-Lock 陷阱

早期多处理器（如 Intel 486/Pentium 时代）遇到带 `lock` 前缀的原子指令时，会直接拉低物理主板总线的 `LOCK#` 引脚锁死整条内存总线（Bus Locking），导致其他核心哪怕读写完全不相关的地址也被全线冻结。

现代多核处理器几乎全部采用基于一致性协议的 **Cache Locking**（缓存锁）机制：
1. 核心向一致性互连发出独占读请求 `BusRdX`（目录协议中为 `GetM`），将目标地址所在缓存行以 **`M`（Modified）独占态**取入本地 L1 Data Cache；
2. 在极短的 RMW 原子执行窗口（从 L1 读出旧值 → ALU 比较/运算 → 将新值写回 L1 缓存行）内，该核心的监听控制器**短暂推迟响应**一切针对该缓存行的外部 Snoop 或目录失效请求；
3. 新值写入完成后立即解除延迟，恢复对外响应。

这种设计极其精妙：**原子性完全复用现有的缓存一致性独占权机制**，且锁定粒度精确收敛到单条 64 字节缓存行，其他核访问不同缓存行完全并行无阻。

<div class="callout" markdown="1">
<strong>系统性能深坑 · 未对齐原子操作的 Split-Lock 悬崖</strong>

如果程序员误将原子变量放置在跨越两条 64 字节缓存行边界的地址上（例如偏移 `62` 字节处的 4 字节 `int`），硬件无法通过锁定单条缓存行来保证原子性，被迫退化为全局总线锁（Split Lock），直接锁死整个内存子系统并触发流水线清空，吞吐量可能暴跌 $10\times\text{--}100\times$。现代 Linux 内核甚至专门提供了 `split_lock_detect` 机制用于捕获并惩罚产生 Split Lock 的进程。
</div>

### 2.3 四类主流硬件原子原语对比与 x86 `lock cmpxchg` 剖析

Slide 21 专门剖析了 x86 架构的核心原子原语 **`lock cmpxchg`**（Compare-and-Exchange，即 CAS）：

```asm
lock cmpxchg dst, src
```

其硬件原子语义严格等价于以下逻辑（`EAX` 为隐式累加器寄存器，`ZF` 为标志寄存器零标志位，`lock` 前缀确保缓存锁原子性与全内存屏障）：

```c
// 硬件单步原子执行
if (*dst == EAX) {
    ZF = 1;
    *dst = src;       // 期望值匹配：写入新值
} else {
    ZF = 0;
    EAX = *dst;       // 期望值失配：将当前真实内存值回填到 EAX
}
```

> **Slide 21 随堂自测速解**：如何用 `lock cmpxchg` 实现原子 `test_and_set(int* addr)`？只需把期望值 `EAX` 设为 `0`，目标值 `ECX` 设为 `1`，执行一次 `lock cmpxchg [rdi], ecx` 即可——若原值为 `0` 则原子改写为 `1` 且 `EAX` 保持 `0`（成功）；若原值为 `1` 则内存不变且硬件自动把 `1` 载入 `EAX`（失败）。完整汇编与边界细节见文末自测题 2。

将四大硬件原子原语并列对比，可以清晰看清 CISC 与 RISC 在并发硬件设计上的两条演进路线：

| 硬件原语 | 代表 ISA 指令 | 核心语义与共识能力 | 典型锁/结构应用 | 硬件微架构特征与工程陷阱 |
| :--- | :--- | :--- | :--- | :--- |
| **Test-and-Set** (`TS`) | 旧式 `ts` / x86 `xchg` | 读旧值并置 `1`；共识数 $= 2$ | TS 锁、TTS 锁、退避锁 | 表达力弱，无法单独构建通用无锁结构；即使失败也会发射 `BusRdX` |
| **Fetch-and-Op** | x86 `lock xadd`、ARM `LDADD`、RISC-V `AMOADD` | 原子读旧值并执行加/减/交换；共识数 $= 2$ | Ticket 锁、Array 锁、MCS 入队（`swap`）、屏障计数器 | 单指令必然成功，高竞争下无重试活锁；现代互连支持在 LLC/目录端就地执行（Far Atomics） |
| **Compare-and-Swap** (`CAS`) | x86 `lock cmpxchg`、ARM `CAS` | 条件交换；共识数 $= \infty$（通用并发完备） | MCS 释放检查、无锁队列/链表（L17）、模拟任意 RMW | CISC 单指令且隐含全内存屏障；**存在 ABA 问题**（值经 $A \to B \to A$ 变化无法察觉） |
| **Load-Linked / Store-Conditional** (`LL/SC`) | ARM `LDXR`/`STXR`、RISC-V `LR`/`SC` | `LL` 读值并立缓存行保留位；`SC` 仅当保留未被破坏时写成功；共识数 $= \infty$ | RISC 架构实现所有锁与无锁结构 | 契合精简流水线且**天然免疫 ABA**（中途任何写均失效保留位）；但易受伪共享/中断触发**伪失败**（Spurious Failure） |

---

## 三、自旋锁演进全景：缓存一致性流量数学推导与工程权衡

在深入剖析六代自旋锁的流量跃迁前，可先借助下方交互式一致性状态机回顾 `BusRd`（获取 `S`/`E` 态）与 `BusRdX`（获取 `M` 态并全核失效）以及目录 3-Hop 事务的触发机制——锁性能的每一次数量级跃升，本质上都是在消灭多余的 `BusRdX` 与广播失效：

<div data-widget="cmu418-coherence-fsm"></div>

### 3.1 朴素 Test-and-Set 锁：持锁期写风暴与“二次伤害”

观察 Slide 11 的三核一致性时序图，可以看到朴素 **Test-and-Set（TS）锁**在写失效监听总线上的灾难性行为：

![Slide 11：Test-and-Set 锁在三核上的缓存一致性流量时序图。P0 在橙色持锁区间内，P1 与 P2 的每次失败 T&S 都会向总线发射 BusRdX，持续抢占并反复失效锁变量所在的缓存行，甚至在 P0 持有锁期间就立刻失效了 P0 本地的锁行副本，迫使 P0 解锁时必须再次发送 BusRdX 抢占总线。](/assets/images/16_synchronization_s11.png)

**精准作答 Slide 12 随堂思考题（Check your understanding）**：
1. **P0 持有锁的时间跨度**：从 P0 首次 `T&S` 成功执行 `Update line in cache (set to 1)` 开始，一直延续到 P0 执行 `Update line in cache (set to 0)` 结束（即图中完整的橙色高亮区间）。
2. **P0 缓存中何时保存有该锁缓存行的有效副本**？这是一个极其反直觉的硬件真相——**在 P0 持锁的绝大部分时间里，P0 自己缓存中的锁行竟然是 `I`（Invalid）无效态**！P0 仅在两个极短瞬间持有有效副本：① 刚写 `1` 获得锁之后、直到 P1 紧接着发出第一次失败 `T&S` 的 `BusRdX` 把 P0 失效之前；② P0 解锁时发出 `BusRdX` 写 `0` 之后、直到 P1 下一次 `T&S` 再次把 P0 失效之前。

**为什么 TS 锁的性能曲线随核数 $P$ 呈超线性爆炸（Slide 13）？**
哪怕锁值已经是 `1`，`ts` 在硬件上依然是**无条件写指令**，每次自旋都会向总线发射 `BusRdX` 抢夺 `M` 态独占权。在 Culler-Singh-Gupta 基准测试（$P$ 个核合计执行 $N$ 次加解锁，图中已扣除临界区自身耗时）中，TS 锁暴露出双重灾难：
- **交接延迟暴涨**：当锁持有者结束临界区、准备执行 `st mem[addr], #0` 释放锁时，由于自己的锁行早已被等待者失效，它必须**重新发起 `BusRdX` 并排在 $P-1$ 个疯狂自旋的无效 `BusRdX` 后面争抢总线仲裁**，连“交出锁”都变得步履维艰；
- **隐藏的二次伤害**：未计入纵轴的临界区内部普通数据访存同样依赖这条被 $100\%$ 打满的共享总线，总线饱和会直接拖慢临界区本身的执行速度，进而拉长锁持有时间，形成恶性正反馈！

为了系统评价后续各类锁的优劣，Slide 14 确立了多核锁设计的**五大核心评价维度**：

![Slide 14：理想锁性能的五大评价维度——低无竞争延迟、低互连流量、随处理器规模的可扩展性、低存储开销与公平性（理想为 FIFO）；底部红字总结朴素 Test-and-Set 锁仅满足低无竞争延迟与低存储开销（1 个 int），其余三项全面不及格。](/assets/images/16_synchronization_s14.png)

### 3.2 Test-and-Test-and-Set（TTS）与指数退避：从持续风暴到释放惊群

**第一代进化：Test-and-Test-and-Set（TTS）锁（Slides 15–17）**。既然问题在于持锁期间不断发射写请求，我们只需在原子 `test_and_set` 之前套一层**纯只读内循环**：

```c
void Lock(volatile int* lock) {
    while (1) {
        while (*lock != 0);              // 1. 内层只读自旋：本地 L1 S 态零流量！
        if (test_and_set(*lock) == 0)    // 2. 观测到释放后再发原子写抢锁
            return;
    }
}

void Unlock(volatile int* lock) {
    *lock = 0;
}
```

分析 TTS 锁在 $P$ 核写失效总线上的全流程一致性流量（Slides 16–17）：
- **持锁期（完全静默）**：$P-1$ 个等待核各执行一次读缺失 `BusRd` 后，锁行以 `S` 态驻留在所有等待核缓存中。只要持锁核不释放，**互连流量严格为 $0$**，临界区内部数据访存不再受丝毫干扰！
- **释放瞬间的惊群效应**（Thundering Herd）：
  1. 持锁核写 `*lock = 0`：发出 $1$ 次 `BusRdX`，广播失效全部 $P-1$ 个等待核的副本；
  2. 全员读缺失：全部 $P-1$ 个核立刻各自发出 `BusRd` 读取新值 `0`（共 $P-1$ 次 `BusRd`）；
  3. 全员冲锋抢锁：全部 $P-1$ 个核均跳出内层循环，几乎同时发射 `test_and_set`（共 $P-1$ 次 `BusRdX`）！第 1 个赢得总线的核成功置 `1`，但其余 $P-2$ 个早已发射的 `BusRdX` 仍会依次把锁行像乒乓球般来回抢夺失效，执行失败的 `T&S`；
  4. 失败者回退重载：除最后拿到 `M` 态的失败者外，其余约 $P-2$ 个失败核退回 `while (*lock != 0)` 时需再次发射 `BusRd` 将锁行拉回 `S` 态。

![Slide 17：Test-and-Test-and-Set 锁的特性总结——无竞争延迟略高于 TS 锁（多一次读测试）；互连流量大幅下降至每次锁释放对每个等待核触发一次失效（O(P) 次失效），当所有处理器均缓存该锁时总互连流量可达 O(P²)；存储仍为单 int，但仍无公平性保障。](/assets/images/16_synchronization_s17.png)

<div class="callout" markdown="1">
<strong>精确推导 · 为何 Slide 17 说 TTS 锁存在 $O(P)$ 次失效与 $O(P^2)$ 互连流量？</strong>

在广播总线上，单次锁交接（Per-Handoff）的精确总线事务数为：
$$N_{\text{bus}}^{\text{TTS}} = \underbrace{1}_{\text{unlock BusRdX}} + \underbrace{(P-1)}_{\text{醒来 BusRd}} + \underbrace{(P-1)}_{\text{惊群 BusRdX}} + \underbrace{(P-2)}_{\text{失败重载 BusRd}} = 3P - 3 = O(P)$$

而 $O(P^2)$ 互连流量在体系结构分析中有两层彼此呼应的严格含义：
1. **点对点 / 目录互连上的单次交接消息数**：在不支持物理单周期广播的目录或点对点网络上，释放后 $P-1$ 个核竞相执行 `BusRdX`/`GetM`，若每次失效或探测需触及多达 $O(P)$ 个缓存副本，单次交接产生的网络消息包可达 $O(P^2)$；
2. **全部 $P$ 个竞争核依次完成加解锁的总总线事务数**：第 $k$ 个核释放锁时仍有 $P-k$ 个等待核参与惊群，总事务数为 $\sum_{k=1}^{P} O(P-k) = O(P^2)$。
</div>

**变体尝试：指数退避锁（Test-and-Set with Exponential Backoff，Slide 18）**。为了打散惊群抢锁的时间点，线程在 `test_and_set` 失败后不立刻重试，而是执行指数递增的本地空转延迟 `delay(amount); amount *= 2;`：

```c
void Lock(volatile int* l) {
    int amount = 1;
    while (1) {
        if (test_and_set(*l) == 0)
            return;
        delay(amount);      // 失败后本地空转退避（工程中须设上限并加随机抖动）
        amount *= 2;
    }
}
```

退避锁保持了 1 个 `int` 的极简存储与极低无竞争延迟，也有效削减了持续冲突流量，但它引入了两个致命工程缺陷：
1. **有竞争延迟劣化**（Overshooting）：若锁恰好在某线程进入很长的 `delay(amount)` 之后瞬间释放，锁就会白白空转无人接管，拉高整体延迟；
2. **极端不公平与老线程饥饿**：等待很久的老线程 `amount` 已膨胀至极大值，而刚到达的新线程 `amount = 1` 探测频率极高，会源源不断地插队抢锁，把老线程彻底饿死（事实上的 LIFO 不公平倾向）。

### 3.3 Ticket 锁与 Array 锁：消除争抢风暴与定向唤醒的时空权衡

为什么 TTS 锁在释放瞬间会爆发 $P-1$ 次 `BusRdX` 争抢？根源在于**所有等待核在释放前都不知道谁是下一个赢家**，只能全部用原子写去碰运气！

**破局一：Ticket 锁（叫号锁，Slide 19）**。效仿银行柜台叫号机，用两个计数器把“排队拿号”与“等待叫号”解耦：

```c
struct lock {
    volatile int next_ticket;   // 下一个发放的号码（建议独占 64B 缓存行）
    volatile int now_serving;   // 当前正在服务的号码（建议独占 64B 缓存行）
};

void Lock(lock* l) {
    int my_ticket = atomic_increment(&l->next_ticket); // 入队仅 1 次原子加
    while (my_ticket != l->now_serving);               // 纯只读等待叫号
}

void Unlock(lock* l) {
    l->now_serving++;                                  // 普通自增即可，无需原子指令！
}
```

Ticket 锁实现了两大突破：
- **严格 FIFO 公平**：彻底根除饥饿，先到先得；
- **释放瞬间零原子争抢**：交接时只需等待核读到 `now_serving == my_ticket` 即可直接进入临界区，**无需再发任何 `BusRdX`**！单次锁释放仅产生 **$1$ 次失效**（释放核写 `now_serving++`）+ **$P-1$ 次 `BusRd`**（所有等待核重读 `now_serving`），总线事务严格降至 $P = O(P)$。

**破局二：Array-Based 锁（Anderson 数组锁，Slide 20）**。Ticket 锁的最后一块短板在于所有 $P-1$ 个等待核仍挤在同一个 `now_serving` 缓存行上自旋，导致解锁写 `now_serving++` 依然会广播失效全部 $P-1$ 个核。要将单次交接流量压缩到终极下界 **$O(1)$**，唯一途径是让**每个等待核在各自独立的缓存行上自旋**：

```c
struct lock {
    volatile padded_int status[P]; // 每个元素填充至 64B，严禁共享同一缓存行！
    volatile int head;             // 初始 status[0] = 0 (可用), 其余 = 1 (等待)
};

// my_element 需保存为线程私有局部变量（或随锁上下文返回给 unlock）
void Lock(lock* l, int* my_element) {
    *my_element = atomic_circ_increment(&l->head); // 原子环形递增分配独立槽位
    while (l->status[*my_element] == 1);           // 仅在自己独占缓存行上自旋
}

void Unlock(lock* l, int my_element) {
    l->status[my_element] = 1;                     // 复位当前槽位供未来循环复用
    l->status[circ_next(my_element)] = 0;          // 仅写入后继核槽位：定向失效 1 核！
}
```

Array 锁终于实现了梦寐以求的 **$O(1)$ 单次交接流量**（仅 1 次 `BusRdX` 失效唯一后继核 + 后继核 1 次 `BusRd`）与**严格 FIFO 公平**。但 Slide 20 也一针见血地指出了它的两大硬伤：
1. **空间复杂度线性爆炸**：单把锁就必须静态预分配 $P \times 64\text{ B}$ 的填充数组。若系统有 $P = 64$ 核且细粒度并发数据结构拥有 $L = 10^6$ 把锁（例如哈希表桶锁），仅锁数组就会吞噬高达 $4\text{ GB}$ 内存，且 $P$ 必须提前固定；
2. **原子环形递增延迟较高**：硬件通常没有原生 `atomic_circ_increment`，需要取模（仅当 $P$ 为 2 的幂时可用 `fetch_and_add` 加掩码近似，否则退化为 CAS 循环），推高了无竞争延迟。

<div class="callout" markdown="1">
<strong>实战避坑 · Ticket 锁与 Array 锁的伪共享地雷</strong>

1. **Ticket 锁双字段隔离**：若 `next_ticket` 与 `now_serving` 紧挨着落在同一条 64 字节缓存行内，那么**每当有新线程到达**执行 `atomic_increment(&next_ticket)`，其 `BusRdX` 就会连带把所有正在自旋读 `now_serving` 的老线程的缓存行全部失效！在到达率高的负载下，必须用 64 字节填充隔离两字段。
2. **Array 锁的 `padded_int`**：若把 `status[P]` 错写成普通 `int status[P]`，每 16 个 `int` 会挤进同一条缓存行，释放核写 `status[next] = 0` 会瞬间失效相邻 15 个等待核的缓存行，把 $O(1)$ 定向唤醒彻底打回伪共享风暴（参见 [Lecture 08 局部性与伪共享](../08_progperf2/)）。
</div>

### 3.4 MCS 队列锁深度剖析：链表演化与两大隐蔽并发不变量

如何既保留 Array 锁的 **$O(1)$ 定向交接流量**与 **FIFO 公平**，又把 $L$ 把锁、$P$ 个核的总存储开销从 $O(L \cdot P)$ 压缩到紧凑的 **$O(L + P)$**？**MCS 队列锁**（Mellor-Crummey & Scott, 1991；Slide 22）给出了教科书级的最优解——也是现代 Linux 内核 `qspinlock` 的核心骨架：

- 全局锁 `glock` 只存一个指向**队尾节点**的指针（$O(1)$ 空间/锁）；
- 每个申请锁的线程在**自己的线程栈**（本地 NUMA 节点私有内存）上动态提供一个轻量级队列节点 `mlock = {state, next}`（任意时刻每个活跃线程至多等待一把锁，故全系统活跃节点总数至多为 $P$，总空间严格为 $O(L + P)$）；
- 线程永远只在自己本地的 `mlock->state` 上自旋，释放者直接写 `mlock->next->state = UNLOCKED` 定向唤醒唯一后继！

```text
[状态 0: 空闲]
  glock ──► NULL

[状态 1: T0 执行 prev = atomic_swap(glock, m0)，返回 NULL → 直接持锁]
  glock ──────────────────────┐
                              ▼
                     ┌─────────────────┐
                     │ m0 (T0 持锁中)   │
                     │ state: UNLOCKED │
                     │ next : NULL     │
                     └─────────────────┘

[状态 2: T1、T2 依次入队形成 FIFO 单向链表，各自在本地私有缓存行静默自旋]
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

[状态 3: T0 释放 — 见 m0->next == m1 ≠ NULL，执行 m1->state = UNLOCKED]
  • 仅产生 1 次定向失效（只失效 T1 的 m1，T2 的 m2 缓存行纹丝不动！）
  • T1 立即进入临界区；T0 随即安全释放自己的栈节点 m0。
```

对照 Slide 22 的完整伪代码，理解 MCS 锁必须吃透两条生死攸关的并发不变量：

```c
void AcquireQLock(qnode** glock, qnode* mlock) {
    mlock->next  = NULL;
    mlock->state = UNLOCKED;
    qnode* prev = atomic_swap(glock, mlock);  // (1) 原子抢占队尾并获取前驱
    if (prev == NULL) return;                 // 队列原本为空，直接持锁返回
    mlock->state = LOCKED;                    // (2) 必须在链接前驱之前置 LOCKED！
    prev->next   = mlock;                     // (3) 公开自己给前驱（需 Release 语义）
    while (mlock->state == LOCKED) ;          // (4) 本地缓存行自旋（需 Acquire 语义）
}

void ReleaseQLock(qnode** glock, qnode* mlock) {
    do {
        if (mlock->next == NULL) {
            qnode* x = CMPXCHG(glock, mlock, NULL); // (A) 仅当自己仍是队尾时清空 glock
            if (x == mlock) return;                 // 确实无人排队，安全释放！
        } else {
            mlock->next->state = UNLOCKED;          // (B) 定向唤醒唯一后继，O(1) 流量！
            return;
        }
    } while (1);
}
```

1. **并发不变量 1（防唤醒丢失）**：为什么 `(2) mlock->state = LOCKED` **严禁**排在 `(3) prev->next = mlock` 之后？
   一旦执行 `(3) prev->next = mlock`，前驱线程在释放时就能立即观测到后继存在并写入 `mlock->state = UNLOCKED` 离开。若此时当前线程尚未执行 `(2)`，随后执行的 `mlock->state = LOCKED` 就会把前驱刚送达的唤醒信号彻底覆写抹除，导致当前线程与队列后方所有等待者**永久死锁**（Lost Wakeup）！实际上，在 `(1) atomic_swap` 之前就直接初始化 `mlock->state = LOCKED` 同样正确且更紧凑（因为 `prev == NULL` 时直接返回，根本不读 `state`）。
2. **并发不变量 2（关闭瞬态半链接窗口）**：为什么 `ReleaseQLock` 需要 `do ... while (1)` 和 `CMPXCHG`？
   因为后继线程 `T1` 的入队分为两步非原子动作：先执行 `(1) atomic_swap(glock, m1)` 改写全局队尾，过几条指令后才执行 `(3) m0->next = m1`。在这段极短的**瞬态半链接窗口**（Transient Unlinked Window）内，若持锁者 `T0` 恰好来释放锁，会看到 `m0->next == NULL`！
   - 如果 `T0` 贸然写 `*glock = NULL`，就会把已经入队的 `T1` 彻底弄丢导致队列断链；
   - 借助 `(A) CMPXCHG(glock, m0, NULL)`，`T0` 立即发现 `*glock` 已变成 `m1 != m0`，从而 **100% 确信必有一个后继者正在赶来填写 `m0->next` 的路上**；
   - 于是 `T0` 在 `do ... while (1)` 中短暂等待几拍，待 `T1` 完成 `m0->next = m1` 后，下一轮循环立即走入 `(B)` 完成精准的 $O(1)$ 定向唤醒！

### 3.5 六代自旋锁全维量化对比总表

| 锁实现 | 持锁期流量 | 单次交接总线事务（Per Handoff） | 全部 $P$ 核依次过锁总流量 | 无竞争延迟 | 总存储开销（$L$ 锁，$P$ 核） | 公平性 | 核心瓶颈与工程权衡 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **Test-and-Set (`TS`)** | **持续 `BusRdX` 风暴** | 无界（至少 $\Omega(P)$） | **$O(P^2)$ 以上持续饱和** | 极低（1 次 `ts`） | $O(L)$（1 `int`/锁） | 无（易饥饿） | 打满总线，连解锁和临界区内部数据访存都被阻塞 |
| **Test-and-Test-and-Set (`TTS`)** | **$0$**（本地 `S` 态） | **$3P - 3 = O(P)$ 惊群**（含 $P$ 次 `BusRdX`） | **$O(P^2)$**（目录网络单次交接即可能 $O(P^2)$） | 略高于 TS（读 + `ts`） | $O(L)$（1 `int`/锁） | 无（易饥饿） | 释放瞬间全员 `BusRdX` 争抢，引发严重惊群 |
| **TS + 指数退避（Backoff）** | 较低（指数稀疏） | 平均优于 TS/TTS，无 $O(1)$ 上界 | 随参数改善，仍非 $O(P)$ | 无竞争低；**有竞争高**（退避过头） | $O(L)$（1 `int`/锁） | **极差（严重饥饿）** | 新到达线程退避短，持续插队饿死老线程 |
| **Ticket Lock** | **$0$**（读 `now_serving`） | **$P = O(P)$**（1 次 `BusRdX` + $P-1$ 次 `BusRd`） | **$O(P^2)$**（累计读重载 $\sum(P-k)$） | 很低（1 次 `xadd`） | $O(L)$（2 `int`/锁，建议跨行填充） | **严格 FIFO** | 彻底消灭解锁写风暴，但全体等待者共享 `now_serving` 仍全员失效重载 |
| **Array-Based Lock** | **$0$**（读独立缓存行） | **$2 = O(1)$**（1 次定向 `BusRdX` + 1 次 `BusRd`） | **$O(P)$** | 中等（原子环形自增） | **$O(L \cdot P)$**（每锁 $P$ 条缓存行） | **严格 FIFO** | 达成 $O(1)$ 交接，但海量细粒度锁时内存爆炸且 $P$ 须固定 |
| **MCS Queue Lock** | **$0$**（读本地栈节点） | **$2 = O(1)$**（1 次定向 `BusRdX` + 1 次 `BusRd`） | **$O(P)$** | 略高（入队 `swap` + 释放 `CAS`） | **$O(L + P)$**（每锁 1 指针 + 每核 1 节点） | **严格 FIFO** | 兼得 $O(1)$ 流量、FIFO、NUMA 局部性与紧凑空间；API 须传入局部节点 `mlock` |

---

## 四、屏障（Barrier）的正确性证明与拓扑并行化

屏障用于让全部 $P$ 个参与线程在进入下一计算阶段之前彼此对齐。与锁不同，屏障的难点同时来自两个维度：**跨轮次复用的正确性**（防止连续屏障死锁）与**全核汇合的可扩展性**（打破 $O(P)$ 串行延迟墙）。

### 4.1 朴素集中式屏障的确定性死锁证明与伪共享陷阱

观察 Slide 24 的集中式共享计数器屏障代码：

```c
struct Barrier_t {
    LOCK lock;
    int counter; // 初始化为 0
    int flag;    // 注释：flag 应当填充至独立缓存行，为什么？
};

void Barrier(Barrier_t* b, int p) {
    lock(b->lock);
    if (b->counter == 0) {
        b->flag = 0;                 // 首位到达者清零 flag
    }
    int num_arrived = ++(b->counter);
    unlock(b->lock);

    if (num_arrived == p) {          // 末位到达者复位计数并拉高 flag
        b->counter = 0;
        b->flag = 1;
    } else {
        while (b->flag == 0);        // 其余线程自旋等待释放
    }
}
```

**先回答 Slide 24 源码注释中的硬件问题：为什么 `flag` 应该单独填充到另一条缓存行？**
在所有线程陆续到达屏障期间，先到达的线程已经进入 `while (b->flag == 0);` 静默自旋；而后到达的线程仍在反复抢夺 `b->lock` 并递增 `b->counter`。如果 `flag` 与 `lock`/`counter` 共享同一条 64 字节缓存行，那么**每一个后到达线程修改 `lock` 或 `counter` 时，都会通过 `BusRdX` 把全部先到等待线程的 `flag` 缓存行反复失效**，引发 $O(P^2)$ 级别的伪共享一致性抖动！将 `flag` 隔离到独立缓存行后，等待者在到达期间可实现严格零流量自旋。

**更致命的是：当程序连续调用两次同一屏障（`Barrier(b, P); work(); Barrier(b, P);`）时，上述实现必然死锁！** 我们用 $P = 2$ 个线程（`T0`, `T1`）构造一条确定性的致命调度轨迹：

| 逻辑时刻 | 线程 `T0` 动作 | 线程 `T1` 动作 | `b->counter` | `b->flag` | 系统状态 |
| :---: | :--- | :--- | :---: | :---: | :--- |
| $t_1$ | 进入 Barrier #1：见 `counter==0` 置 `flag=0`，`++counter` 得 `1`，解锁后准备进入 `while(flag==0)` | 尚未到达 Barrier #1 | `1` | `0` | `T0` 等待 Barrier #1 释放 |
| $t_2$ | （被调度微延迟或缓存尚未读到最新值） | 进入 Barrier #1：`++counter` 得 `2 == P`，复位 `counter=0`，写 `flag=1`，迅速离开 Barrier #1 | `0` | `1` | Barrier #1 虽已放行，但 `T0` 尚未消费 `flag==1` |
| $t_3$ | 仍停在 Barrier #1 的 `while(flag==0)` 检查前 | 极快跑完 `work()` 并冲入 **Barrier #2**：见 `counter==0`，**执行 `b->flag = 0` 覆写释放标志**！随后 `++counter` 得 `1`，进入 Barrier #2 自旋 | `1` | **`0`** | **Barrier #2 抹掉了 Barrier #1 的释放信号！** |
| $t_4$ | 在 Barrier #1 读取 `b->flag`，读到 **`0`**，继续死等 | 在 Barrier #2 读取 `b->flag`，读到 **`0`**，继续死等 | `1` | `0` | **永久死锁（Deadlock）** |

**根因抽象**：单一极性的 `flag`（永远用 `0` 代表“等待”、用 `1` 代表“放行”）无法区分“上一轮屏障的放行态”与“下一轮屏障的等待态”，导致快线程提前进入第 $k+1$ 轮时污染了慢线程在第 $k$ 轮尚未观测到的信号。

### 4.2 双计数器方案的代价与隐蔽竞态剖析

Slide 25 提出的第一反应修复思路是增设一个 `leave_counter`（初始化为 `P`）：在下一轮首位到达者清零 `flag` 之前，先等待上一轮所有线程递增 `leave_counter` 直到等于 `P`（确认无慢线程滞留在上一轮屏障内）。

这种方案在教学上点明了“隔离相邻轮次生命周期”的本质，但在工程上既低效又藏有微妙漏洞：
1. **双倍锁争用与双自旋**：每个线程退出屏障时都必须再次抢占全局锁执行 `leave_counter++`，直接把串行锁热点与延迟翻倍；
2. **Slide 25 代码中的隐蔽竞态漏洞**：若两个快线程 `T1` 与 `T2` 先后进入 Barrier #2 且此时慢线程 `T0` 尚未离开 Barrier #1，则 `T1` 和 `T2` 都会看到 `arrive_counter == 0` 且 `leave_counter != P`，于是双双释放锁卡在 `while (b->leave_counter != P);`。当 `T0` 终于离开使 `leave_counter == P` 后，若 `T1` 先醒来抢到锁清零 `flag` 甚至推动整轮 Barrier #2 完成释放（`flag = 1`），此时才刚醒来的 `T2` 继续执行分支内的 **`b->flag = 0`**，就会再次把已释放的 Barrier #2 破坏！（至少须改用 `while` 重检条件，但更优解是彻底抛弃双计数器。）

### 4.3 感应反转屏障（Sense-Reversing Barrier）：归纳证明与弱内存序约束

Slide 26 给出了工程界最优雅的集中式屏障——**感应反转屏障**（Sense-Reversing Barrier）：不再重置共享 `flag` 回 `0`，而是让每个线程维护私有极性变量 `local_sense`（初始为 `0`，与共享 `b->flag = 0` 一致），每进入新一轮屏障就将自己的 `local_sense` 取反，只等 `b->flag == local_sense`：

```c
struct Barrier_t {
    LOCK lock;
    int counter; // 初始化为 0
    int flag;    // 初始化为 0（建议单独填充缓存行）
};

// 每核/每线程私有局部变量（或 thread_local），初始化为 0
thread_local int local_sense = 0;

void Barrier(Barrier_t* b, int p) {
    local_sense = (local_sense == 0) ? 1 : 0; // 每轮翻转期望极性：1, 0, 1, 0...
    lock(b->lock);
    int num_arrived = ++(b->counter);
    if (num_arrived == p) {                   // 末位到达者（注意用局部变量判定）
        unlock(b->lock);
        b->counter = 0;                       // (1) 必须先复位 counter
        // 弱内存序架构此处须加 Store-Release 语义！
        b->flag = local_sense;                // (2) 再翻转 flag 放行全员
    } else {
        unlock(b->lock);
        while (b->flag != local_sense);       // 仅 1 次自旋（弱内存序需 Load-Acquire）
    }
}
```

> **代码细节勘误**：Slide 26 幻灯片原文在 `if` 条件处写了 `if (b->counter == p)`，虽然该判断仍在 `lock(b->lock)` 保护内因而安全，但直接写 `if (num_arrived == p)` 更加清晰且避免额外访存；同时注意 `b->counter = 0` 发生在 `unlock(b->lock)` 之后为何依然安全？——因为此时所有其他 $P-1$ 个线程都正卡在 `while (b->flag != local_sense)` 处，在 `b->flag` 被翻转之前，**绝不会有任何其他线程进入下一轮屏障修改 `b->counter`**！

**归纳不变量正确性证明**：
设第 $k$ 轮屏障（$k = 1, 2, \dots$）对应的目标极性为 $s_k = k \bmod 2 \in \{1, 0\}$，初始 $b\text{->flag} = 0 = s_0$。
- **不变量**：只要仍有至少 $1$ 个慢线程尚未观测到 `b->flag == s_k` 并离开第 $k$ 轮屏障，那么已经冲入第 $k+1$ 轮屏障的快线程总数严格满足 $n_{k+1} \le P - 1 < P$；
- 这些冲入第 $k+1$ 轮的快线程将各自私有的 `local_sense` 翻转为 $s_{k+1} = 1 - s_k$，递增 `b->counter` 后进入 `while (b->flag != s_{k+1})` 安静等待——**它们绝不会改写 `b->flag`（此时仍稳固保持为 $s_k$）**；
- 只有当最后一个慢线程消费了 `b->flag == s_k`、完成阶段计算并作为第 $P$ 个到达者步入第 $k+1$ 轮时，才会触发 `num_arrived == P` 并把 `b->flag` 翻转为 $s_{k+1}$。由此，跨轮次状态污染被从数学上彻底根绝，且自旋次数由双计数器方案的 2 次锐减为 **1 次**！

<div class="callout" markdown="1">
<strong>体系结构必考陷阱 · 末位线程的两行写操作严禁重排</strong>

在 ARMv8、RISC-V 等弱内存序处理器（详见 [Lecture 20 内存一致性模型](../20_consistency/)）上，若 `b->counter = 0;` 与 `b->flag = local_sense;` 之间没有内存序约束，硬件可能先让 `b->flag = local_sense` 对其他核可见：快线程立刻唤醒冲进下一轮并把 `b->counter` 加到 `1`，随后迟到的 `b->counter = 0` 把它抹回 `0`，导致下一轮最多计到 $P-1$ 而全体死锁！此外，屏障还必须保证“所有线程屏障前的共享数据写入对所有线程屏障后的读取可见”。因此标准工程实现必须让 `b->flag = local_sense` 带 **Store-Release** 语义，让 `while (b->flag != local_sense)` 带 **Load-Acquire** 语义。
</div>

### 4.4 突破 $O(P)$ 串行墙：组合树屏障与散布屏障的拓扑依赖

即便使用了感应反转屏障，集中式结构在多核扩展时依然会撞上一堵不可逾越的串行墙（Slide 27）。我们精确核算集中式屏障单次执行的通信与关键路径开销（假设底层采用 $O(1)$ 锁如 MCS 锁）：

1. **总互连流量 $= O(P)$**：
   - 到达阶段：全部 $P$ 个线程串行获取屏障锁并更新计数器，产生约 $2P$ 次写事务（$O(P)$ 流量）；
   - 释放阶段：末位线程执行 $2$ 次写事务复位 `counter` 并翻转 `flag`，其中写 `flag` 失效全部 $P-1$ 个共享核（$O(P)$ 失效流量），随后 $P-1$ 个等待核各发 $1$ 次读缺失读取新 `flag`（$P-1$ 次读事务）。
2. **关键路径延迟（Span）$= O(P)$**：
   无论流量多干净，全部 $P$ 个线程都必须**排成单队串行抢占同一把屏障锁、递增同一个计数器**！当 $P = 64$ 或 $1024$ 核时，$O(P)$ 的串行延迟完全不可接受。

在具备并行多路径的现代片上/集群互连拓扑（如 2D Mesh、2D Torus、Fat-Tree；详见 [Lecture 15 互连网络](../15_interconnects/)）上，可通过两种经典拓扑算法将关键路径延迟（Span）压缩至 **$O(\log P)$**：

```text
【方案 A：组合树屏障（Combining Tree Barrier，Slide 28，以 P=8 二叉树为例）】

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

  • 每颗内部节点仅承受 k 个子节点的局部竞争（k=2 时每层几乎零争用）；
  • 仅该节点第 k 个到达者向父节点递归递增，其余 k-1 个核在当前节点 flag 上自旋；
  • 根节点集齐后逐级向下广播释放；总消息数 O(P)，关键路径 Span = 2·log_k(P)。


【方案 B：散布屏障（Dissemination Barrier，无根全对称，以 P=8 为例，仅需 ⌈log₂ 8⌉ = 3 轮）】

  Round 0 (stride = 2⁰ = 1):  Pi 通知 P(i+1 mod 8)    [P0→P1, P1→P2, ..., P7→P0]
  Round 1 (stride = 2¹ = 2):  Pi 通知 P(i+2 mod 8)    [P0→P2, P1→P3, ..., P7→P1]
  Round 2 (stride = 2² = 4):  Pi 通知 P(i+4 mod 8)    [P0→P4, P1→P5, ..., P7→P3]

  • 经过 Round 0，P0 收到 P7 信号，确知 {P0, P7} 均已到达；
  • 经过 Round 1，P0 收到 P6 信号（P6 已涵盖 {P6, P5}），故 P0 确知 {P0, P7, P6, P5} 到达；
  • 经过 Round 2，P0 收到 P4 信号（P4 已涵盖 {P4, P3, P2, P1}），故 P0 确知全体 8 核均已到达！
```

> **Slide 28 关键拓扑洞察：为什么组合树屏障在共享总线上毫无意义？**
> 组合树屏障提速的前提是**不同子树之间的通信可以物理并行**！在单条共享总线上，所有节点发往父节点的写事务仍会被强行序列化在同一条物理总线上，不仅无法缩短 $O(P)$ 总时间，反而额外增加了多层锁和树节点跳转的常数开销。你可以拖动下方交互计算器观察 Ring、2D Mesh 与 2D Torus 随核数 $N=k^2$ 增长时的对分带宽与网络直径变化，直观理解为何高对分带宽的非总线互连是树形/散布屏障发挥 $O(\log P)$ 威力的物理前提：

<div data-widget="cmu418-interconnect"></div>

| 屏障架构 | 关键路径延迟（Span） | 总互连消息数 | 共享争用热点 | 自旋内存局部性 | 最佳适用互连拓扑 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **感应反转集中式屏障** | $O(P)$（全局单锁串行） | $O(P)$（含广播失效） | 极高（单锁 + 单 `flag`） | 全核共享同一 `flag` 缓存行 | 小规模共享总线（$P \le 8$） |
| **组合树屏障**（$k$ 叉树） | $2\log_k P = O(\log P)$ | **$O(P)$** | 低（分散至树各层局部节点） | 子树节点共享父节点 `flag` | 大规模目录 / 2D Mesh / Fat-Tree（带宽敏感时优） |
| **散布屏障**（Dissemination） | **$\lceil \log_2 P \rceil$**（无下降波，延迟约减半） | $O(P \log P)$ | **零热点**（完全对称点对点） | **极佳**（每核只自旋本地私有数组） | 大规模分布式共享内存 / NUMA / 高对分带宽互连 |

---

## 五、课程延伸与前瞻：为什么锁并非并发控制的终点？

讲义最后一页（Slide 29）抛出了一个直击并发编程范式转换的终极追问——**如果我们面对的共享变量竞争极低，两个处理器几乎不可能同时进入临界区，还要每次都乖乖付出加锁的代价吗？**

![Slide 29：课程衔接预告——针对低竞争共享变量提出“面向常见情况优化”的乐观并发设想：跳过加锁直接进入临界区，但一旦在执行中途不幸遭遇另一处理器并发闯入，该如何检测冲突并安全恢复？](/assets/images/16_synchronization_s29.png)

即使 MCS 锁已经把锁交接的一致性流量压榨到了理论下界 $O(1)$，基于锁的**悲观并发控制**（Pessimistic Concurrency Control）依然受困于三大无法通过优化锁算法自身消除的结构性天花板：
1. **锁护航（Lock Convoy）与持有者抢占**：只要持锁线程中途遭遇操作系统抢占、缺页异常或长尾 I/O，整条队列中排在它身后的所有线程都会集体瘫痪，系统丧失无阻塞的前向进度；
2. **不可组合性**（Non-Composability）：两个各自内部加锁、独立线程安全的容器（例如两个并发哈希表），无法通过直接组合调用变成一个原子复合操作（例如从表 A 原子迁移元素到表 B），强行嵌套加锁极易引发经典的 AB-BA 死锁；
3. **低竞争场景的保守税**：即便并发冲突的概率低于 $0.1\%$，悲观锁每次依然必须执行昂贵的硬件原子指令与内存屏障，且把原本操作不同键值的非冲突线程强行串行化。

沿着 Slide 29 提出的“面向常见情况乐观执行 + 冲突检测与回滚”思想，课程将自然迈入后续两讲：
- [Lecture 17：细粒度锁与无锁（Lock-Free）并发数据结构](../17_lockfree/) —— 剖析如何用 `CAS` 实现系统级始终推进的无锁队列与无锁链表，并攻克内存回收中的 ABA 难题；
- [Lecture 18：事务内存（HTM / STM）](../18_transactionalmem/) —— 探索如何让硬件缓存一致性协议原生承担乐观并发的读集/写集冲突检测与原子提交/回滚。

---

## 六、工程自测与深度思考题

<details class="problem-details">
<summary>自测题 1：精解 Slide 11–13 —— TS 锁缓存行驻留区间追踪与二次性能塌缩</summary>
<div class="details-body" markdown="1">

**题目**：
1. 结合 Slide 11（三核 `P0`、`P1`、`P2` 的 Test-and-Set 时序图），精确指出在 `P0` 持有锁期间，哪些时刻 `P0` 的 L1 缓存中拥有锁变量的**有效副本**？
2. 在 Slide 13 的 Culler-Singh-Gupta 基准测试中，纵轴已经扣除了临界区自身的理想计算时间，只统计加锁/解锁耗时，为何随着核数 $P$ 增加，加解锁时间仍然呈现超线性飙升？如果把临界区计算时间加回总运行时间，总耗时增幅为什么会比单看锁开销曲线更惨烈？

---

**解析与推导**：

1. **有效副本驻留区间**：
   - `P0` 仅在两个极短窗口内持有有效副本：
     - **窗口一**：`P0` 首次 `T&S` 发出 `BusRdX` 并将缓存行写为 `1`（进入 `M` 态）之后，到 `P1` 发出第一次失败 `T&S` 的 `BusRdX` 将 `P0` 失效（降为 `I` 态）之前；
     - **窗口二**：`P0` 执行解锁写入 `0` 时重新发出 `BusRdX` 获取 `M` 态之后，到 `P1` 下一次 `T&S` 的 `BusRdX` 再次将 `P0` 失效之前。
   - **关键洞察**：在 `P0` 执行临界区代码的绝大部分时间里，`P0` 本地缓存中的锁行一直处于 **`I`（Invalid）态**，被 `P1` 和 `P2` 的无效失败 `T&S` 在总线上反复倒手乒乓。
2. **超线性飙升与二次伤害机理**：
   - **锁交接延迟恶化**：由于 `P0` 的锁行早已被失效，`P0` 解锁执行 `st mem[addr], #0` 时必须重新竞争总线发送 `BusRdX`。此时总线上充斥着 $P-1$ 个等待核以满频发射的 `BusRdX`，`P0` 拿到总线的平均排队时间随 $P$ 急剧拉长；
   - **临界区二次伤害**：在真实应用中，临界区内部对共享数据结构的读写同样需要通过这条共享总线拉取缓存行。被自旋 `BusRdX` 彻底饱和的总线会严重阻塞临界区自身的缓存缺失响应，导致**实际持锁时间拉长 → 等待核发射更多 `BusRdX` → 总线更加拥堵**的雪崩式正反馈。

</div>
</details>

<details class="problem-details">
<summary>自测题 2：Slide 21 硬件原子指令实战 —— 用 x86 `lock cmpxchg` 与 RISC `LL/SC` 实现原子原语</summary>
<div class="details-body" markdown="1">

**题目**：
1. 给出使用 x86 `lock cmpxchg` 实现原子 `test_and_set(int* addr)`（Slide 21 原题）与原子 `fetch_and_add(int* addr, int delta)` 的汇编或伪代码实现。
2. 给出使用 RISC 架构 `LL/SC` 实现原子 `fetch_and_add(int* addr, int delta)` 的汇编序列，并从硬件保留粒度解释为何高竞争下 `LL/SC` 可能发生**伪失败**（Spurious Failure）甚至活锁？

---

**解析与推导**：

1. **基于 x86 `lock cmpxchg` 的实现**：
   - **原子 `test_and_set(addr)`**（单条指令，无需循环）：
     ```asm
     ; 输入: RDI = addr, 输出: EAX = 内存旧值 (0 表示抢锁成功, 1 表示已被占用)
     mov  eax, 0
     mov  ecx, 1
     lock cmpxchg [rdi], ecx
     ; 若 [rdi] == 0: 原子写入 1, ZF=1, EAX 保持 0 (抢锁成功)
     ; 若 [rdi] == 1: 内存不变,   ZF=0, EAX 被硬件自动载入 1 (抢锁失败)
     ```
     注意：即使 `[rdi] == 1` 比较失败，现代 x86 处理器执行 `lock cmpxchg` 时依然需要预先以 `M` 态独占获取该缓存行（产生 `BusRdX`），因此不可直接把 `lock cmpxchg` 放进无读检测的紧循环中空转。
   - **原子 `fetch_and_add(addr, delta)`**（当缺少 `lock xadd` 时用 CAS 循环模拟）：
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
       LL   R0, 0(R1)        ; 读出旧值，并在本地建立该缓存行的 Reservation 保留位
       ADD  R3, R0, R2       ; 在寄存器中计算新值
       SC   R3, 0(R1)        ; 条件写回：若保留位完好则写入并置 R3=1，否则置 R3=0
       BEQZ R3, retry        ; 失败则回到 retry 重试
   ```
   - **伪失败与活锁根因**：`LL/SC` 的硬件监视器（Reservation Monitor）通常以**整条 64 字节缓存行**为单位而非单个 4 字节字。只要其他核心修改了**同一缓存行内的任何无关变量**（伪共享），或者本地发生时钟中断、上下文切换、缓存容量驱逐，都会清空保留位导致 `SC` 无辜失败。高竞争下，若某核的 `LL` 实现激进地请求独占权，两核交替执行 `LL` 会相互失效对方的保留位而陷入双双失败的活锁。为此，现代 ARMv8.1 LSE 与 RISC-V Zacas 扩展都补充了单指令 `LDADD`/`CAS`（Far Atomics）以在高竞争场景替代 `LL/SC` 循环。

</div>
</details>

<details class="problem-details">
<summary>自测题 3：量化压测 —— $P=16$ 核共享总线下 `TTS`、`Ticket` 与 `MCS` 锁的单次交接事务精算</summary>
<div class="details-body" markdown="1">

**题目**：假设一台 16 核共享总线多处理器采用写失效 MESI 协议，所有 $P = 16$ 个核正在竞争同一把锁（1 核持锁，15 核处于稳定等待状态）。忽略临界区内部访存，请精确统计**从持锁核执行解锁开始，到下一核进入临界区且所有其余等待核恢复本地静默自旋为止**，以下三种锁分别在总线上产生的 `BusRdX` 与 `BusRd` 事务数：
1. `TTS` 锁（最坏同步惊群情形）；
2. `Ticket Lock`（`next_ticket` 与 `now_serving` 位于不同缓存行，交接瞬间无新核到达）；
3. `MCS Lock`（15 个等待核均已完整链接在 FIFO 队列中）。

---

**解析与推导**：

1. **`TTS` 锁（$P=16$，15 个等待核）**：
   - 解锁核写 `*lock = 0`：**$1$ 次 `BusRdX`**（失效全部 15 个等待核的 `S` 态副本）；
   - 15 个等待核发生读缺失并读到 `0`：**$15$ 次 `BusRd`**；
   - 15 个等待核同时跳出内循环发射 `test_and_set`：**$15$ 次 `BusRdX`**（第 1 个核抢锁成功置 `1`，后 14 个核依次抢占总线执行失败的 `T&S` 并相互失效）；
   - 14 个失败核退回内层 `while (*lock != 0)` 自旋：除最后那个刚刚拿到 `M` 态的失败核外，其余 $13$ 个（若考虑成功核期间状态变更至多 $14$ 个）需重发读缺失拉回 `S` 态：**$13\text{--}14$ 次 `BusRd`**；
   - **合计**：$16$ 次 `BusRdX` + $28\text{--}29$ 次 `BusRd` $= \mathbf{44\text{--}45}$ **次总线事务**（符合 $3P - 3 = 45$ 闭式公式，且包含高达 $P$ 次破坏性的写失效风暴）。

2. **`Ticket Lock`（$P=16$，15 个等待核）**：
   - 解锁核写 `now_serving++`：**$1$ 次 `BusRdX`**（失效全部 15 个等待核的 `now_serving` 副本）；
   - 15 个等待核重读 `now_serving`：**$15$ 次 `BusRd`**；
   - 恰好 1 个核命中 `my_ticket == now_serving` 直接入临界区（**$0$ 次 `BusRdX`**），其余 14 核保持 `S` 态静默；
   - **合计**：$1$ 次 `BusRdX` + $15$ 次 `BusRd` $= \mathbf{16}$ **次总线事务**（严格等于 $P$，消除了全部争抢写风暴，但仍保留 $O(P)$ 广播读重载）。

3. **`MCS Lock`（$P=16$，15 个等待核）**：
   - 解锁核写 `mlock->next->state = UNLOCKED`：**$1$ 次 `BusRdX`**（仅定向失效唯一后继核的本地节点缓存行，其余 14 个等待核缓存行零扰动）；
   - 唯一后继核读缺失获得 `UNLOCKED`：**$1$ 次 `BusRd`**（Cache-to-Cache 直传）；
   - **合计**：$1$ 次 `BusRdX` + $1$ 次 `BusRd` $= \mathbf{2}$ **次总线事务**（严格 **$O(1)$**，与核数 $P$ 无关——哪怕扩展到 $P = 256$ 核，单次交接依然只需 2 次事务！）。

</div>
</details>

<details class="problem-details">
<summary>自测题 4：MCS 队列锁并发排险 —— 写反 `state`/`next` 与删去 `CMPXCHG` 的故障构造</summary>
<div class="details-body" markdown="1">

**题目**：对照 Slide 22 的 MCS 锁伪代码，请分别构造两线程（`T0`、`T1`）的具体交错执行序列，证明以下两处“看似无害的简化”都会导致灾难性故障：
1. **改动甲**：在 `AcquireQLock` 中，把 `prev->next = mlock;` 写到 `mlock->state = LOCKED;` 之前；
2. **改动乙**：在 `ReleaseQLock` 中，删去 `CMPXCHG` 循环，改为简单判断：`if (mlock->next == NULL) { *glock = NULL; return; } else { mlock->next->state = UNLOCKED; return; }`。

---

**解析与推导**：

1. **改动甲 → 唤醒丢失死锁（Lost Wakeup）**：
   - $t_1$：`T0` 持有锁（`*glock == m0`，`m0->next == NULL`）；
   - $t_2$：`T1` 执行 `prev = atomic_swap(glock, m1)`，拿到 `prev = m0`，`*glock` 更新为 `m1`；
   - $t_3$：`T1` 先执行 `m0->next = m1;`（此时 `m1->state` 尚未被置为 `LOCKED`）；
   - $t_4$：`T0` 恰好执行 `ReleaseQLock`，发现 `m0->next == m1 != NULL`，立刻写入 **`m1->state = UNLOCKED`** 并退出释放；
   - $t_5$：`T1` 继续执行下一行 **`m1->state = LOCKED`**，直接覆盖抹掉了 `T0` 刚送达的 `UNLOCKED`；
   - $t_6$：`T1` 步入 `while (m1->state == LOCKED);`，再无前驱会来唤醒它，**`T1` 及后续所有排队线程永久死锁**。

2. **改动乙 → 队列断链、双核互斥破坏或永久死锁**：
   - $t_1$：`T0` 持有锁（`*glock == m0`，`m0->next == NULL`）；
   - $t_2$：`T1` 调用 `AcquireQLock`，完成 `prev = atomic_swap(glock, m1)`（此时 `*glock` 已变为 `m1`，但 `T1` 尚未执行 `m0->next = m1`）；
   - $t_3$：`T0` 调用简化版 `ReleaseQLock`，读到 `m0->next == NULL`，于是直接执行 **`*glock = NULL`** 并返回！
   - $t_4$：`T1` 恢复执行，写 `m1->state = LOCKED; m0->next = m1;`（此时 `T0` 早已离开，`m0` 甚至已被栈帧销毁形成悬空指针写入！），随后 `T1` 卡死在 `while (m1->state == LOCKED);` 永久死锁；与此同时，若有新线程 `T2` 此时到来看到 `*glock == NULL`，`T2` 直接入锁，彻底绕过已被遗弃在断链上的 `T1`！
   - **结论**：`CMPXCHG(glock, mlock, NULL)` 的原子验证正是用来在瞬态半链接窗口中捕获“队尾已被新来者接管”这一事实的唯一防线。

</div>
</details>

<details class="problem-details">
<summary>自测题 5：屏障弱内存序修复与多核拓扑架构选型</summary>
<div class="details-body" markdown="1">

**题目**：
1. 在 Slide 26 的感应反转屏障中，若运行于 ARMv8 / RISC-V 弱内存序多核芯片且未加任何内存序限定，末位线程的 `b->counter = 0; b->flag = local_sense;` 可能引发哪两类截然不同的并发错误？应如何用最小的 C11/C++11 原子内存序（`memory_order_release` / `memory_order_acquire`）修复？
2. 现需为两台机器设计高频迭代物理仿真程序的屏障原语：机器 A 为 **8 核单芯片共享监听总线**，机器 B 为 **64 核 2D Mesh 片上目录互连网络**。分别应选择集中式感应反转屏障、组合树屏障还是散布屏障？请从 Span、互连流量与拓扑并行度定量说明理由。

---

**解析与推导**：

1. **弱内存序双重故障与最小内存序修复**：
   - **故障一（计数抹除死锁）**：CPU 或编译器将 `b->flag = local_sense` 重排至 `b->counter = 0` 之前对其他核心可见；快线程被唤醒冲入下一轮递增 `b->counter` 后，迟到的 `b->counter = 0` 把该计数清零，导致下一轮屏障永远少算一票而全体死锁。
   - **故障二（阶段数据竞态）**：屏障语义要求第 $k$ 阶段所有线程的共享写必须对第 $k+1$ 阶段所有线程可见。缺少 Release/Acquire 同步边时，等待核屏障后的普通读操作可能乱序提前到 `while (b->flag != local_sense)` 之前执行，读到上一阶段的陈旧数据。
   - **最小高效修复**：
     - 到达计数（锁或 `atomic_fetch_add`）采用 `memory_order_acq_rel`，确保所有非末位线程屏障前的写操作 Happens-Before 末位线程判定 `num_arrived == p`；
     - 末位线程先写 `b->counter = 0;`（或直接将 counter 归零放在最后一步前的 Release 之前），再用 **`atomic_store_explicit(&b->flag, local_sense, memory_order_release)`** 翻转标志，严格禁止 `b->counter = 0` 及一切屏障前访存向下越界；
     - 等待线程用 **`while (atomic_load_explicit(&b->flag, memory_order_acquire) != local_sense);`** 自旋，严格禁止一切屏障后读写向上越界。

2. **跨拓扑屏障架构选型决策**：
   - **机器 A（8 核共享监听总线）→ 选感应反转集中式屏障**（配合独立缓存行填充的 `flag`）：
     共享总线本身一次只能承载 1 笔事务，组合树或散布屏障的“多路径并发通信”优势完全无法兑现，反而平白增加多层树跳转或 $O(P \log P)$ 总消息数；在 $P = 8$ 的小规模下，集中式感应反转屏障仅需 1 次自旋与极简代码路径，且总线硬件原生广播一次 `flag` 翻转的代价极低。
   - **机器 B（64 核 2D Mesh 目录互连）→ 选组合树屏障或散布屏障（首选散布屏障若对延迟极度敏感，选组合树若网络带宽紧张）**：
     - 若用集中式屏障，64 核串行争抢单锁导致 Span $= O(64)$，且单点目录 Home Node 会发生严重拥塞；
     - 8×8 2D Mesh 拥有高达 $8 B$ 的对分带宽与高度并行的局部链路：**组合树屏障**（如 $k=4$ 的 3 层树）仅产生 $O(64)$ 条总消息，且 Span 降至 $2 \log_4 64 = 6$ 步；**散布屏障**虽然总消息数为 $64 \times 6 = 384$（$O(P \log P)$），但无下降唤醒阶段、每核仅自旋本地缓存行、无任何树根热点，端到端关键路径仅需 **$\log_2 64 = 6$ 轮**点对点步进，在高对分带宽 2D Mesh 上可获得最低的屏障同步尾延迟。

</div>
</details>

---

**知识脉络衔接**：本讲完成了从底层硬件原子指令到可扩展自旋锁（MCS）与拓扑感知屏障（Combining Tree / Dissemination）的系统闭环。如果你希望继续深入探索超越悲观锁的并发世界，请前往下一讲 [Lecture 17：细粒度锁与无锁数据结构](../17_lockfree/) 与 [Lecture 18：事务内存（HTM/STM）](../18_transactionalmem/)；若想彻底弄清上文频繁提及的 `Release`/`Acquire` 与 Store Buffer 重排本质，建议同步对照 [Lecture 20：硬件内存一致性模型](../20_consistency/)。
