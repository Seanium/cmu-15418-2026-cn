如果说 [Lecture 16](../16_synchronization/) 回答了“如何在多核缓存一致性协议上构造一把高性能互斥锁与屏障”，那么本讲（Lecture 17：*Fine-grained Synchronization & Lock-Free Programming*）则将视角抬升至**共享数据结构本身**：当操作横跨多个离散堆节点、单条硬件原子指令无力覆盖整个拓扑变换，且操作系统抢占、缺页中断与高核数争用同时来袭时，系统工程师如何在**细粒度锁的可扩展性**与**无锁算法的非阻塞进展**之间做出精确的微架构级权衡？本精学导读从第一性原理出发，贯通硬件 `LOCK` 缓存行锁定、手递手锁的一致性写失效量化、SPSC 与 Michael-Scott MPMC 无锁队列、Treiber 栈 ABA 与 UAF 内存回收体系，以及 Harris 指针 LSB 逻辑标记删除，构建完整的高并发数据结构工程心智模型。

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">维度 1 · 硬件原子边界与单字局限</div>
    <p>x86 LOCK 缓存锁定与 CAS 仅能原子保护单个对齐机器字（或 16B 双字）；多节点指针拓扑的并发一致性必须靠软件协议桥接。</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">维度 2 · 细粒度锁与 MESI 代价</div>
    <p>手递手锁通过严格偏序消除死锁并释放并行度，却把只读遍历变成 O(N) 次原子写 RFO；乐观锁与惰性锁通过解耦查找与加锁破局。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">维度 3 · 逻辑状态机与协作帮助</div>
    <p>多步非原子更新（队列推进 tail、链表删除 B）一旦停滞便破坏无锁性；核心破局法则是在指针中嵌入状态位并让路过线程主动 Helping。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">维度 4 · ABA、UAF 与内存回收</div>
    <p>ABA 是逻辑误判，UAF 是物理野指针崩溃：DWCAS 仅能封堵 ABA，安全释放堆内存必须引入 Hazard Pointers 或 EBR 纪元回收。</p>
  </div>
</div>

---

## 一、核心脉络与第一性原理直觉

### 1.1 为什么硬件原子指令无法直接保护整个数据结构？

在 [Lecture 16](../16_synchronization/) 中，我们已经看到粗粒度互斥锁本身就是昂贵的同步设施（Slide 3）：单次加锁与解锁通常需要至少 1–2 次硬件原子操作（或带释放语义的屏障写），且一旦用单把锁包裹整个数据结构，所有并发操作都会在锁上彻底串行化。为了绕开笨重的软件锁，现代指令集与编程语言迎来了原子原语的“寒武纪大爆发”（Slides 3–6）：

- **GPU 领域原子原语**（Slide 4）：例如 CUDA 提供的 13 类硬件原子函数，覆盖 `atomicAdd`（支持 `int`/`float`）、`atomicSub`、`atomicExch`、`atomicMin`/`atomicMax`、环形自增减 `atomicInc`/`atomicDec`、按位运算 `atomicAnd`/`atomicOr`/`atomicXor` 以及万能的 `atomicCAS`。
- **编译器内建原子函数**（Slide 5）：GCC 提供 `__sync_fetch_and_*`（返回修改前旧值）与 `__sync_*_and_fetch`（返回修改后新值）两大族内建原语，直接映射到底层单字 RMW 硬件指令（现代 GCC/Clang 则推荐使用显式带内存序的 `__atomic_*` 族）：

![Slide 5：GCC 原子内建函数族（__sync_fetch_and_* 与 __sync_*_and_fetch）清单，覆盖加减与按位逻辑运算，支持 1/2/4/8 字节整数类型并直接编译为底层硬件单地址 RMW 原子指令](/assets/images/17_lockfree_s05.png)

- **语言级标准抽象 `std::atomic<T>`**（Slide 6）：C++11 将原子读、写、读-改-写（RMW）与内存序模型（Memory Ordering，默认为最强约束的 `std::memory_order_seq_cst` 顺序一致性）纳入类型系统。工程师必须警惕一个关键实现细节：**`std::atomic<T>` 对任意可平凡复制类型都合法，但并非所有类型都是无锁的！** 当 `sizeof(T)` 超过硬件原生原子字宽（例如自定义 64 字节结构体）时，编译器会在后台静默用全局分片互斥锁模拟原子性；务必用 `obj.is_lock_free()`（或 C++17 的编译期常量 `std::atomic<T>::is_always_lock_free`）显式验证。

在所有原子指令中，**比较并交换**（Compare-And-Swap，简称 `CAS`）具有最高的理论表达能力（共识数 $\infty$）。Slide 7 展示了如何仅用 `atomicCAS` 合成任意复合读-改-写操作（例如 `atomic_max`）：

```cpp
// atomicCAS 概念语义：单地址原子读-比-写，返回写入前的旧值
int atomicCAS(int* addr, int compare, int val) {
    // 以下三行在硬件上作为不可分割的单一原子事务执行
    int old = *addr;
    *addr = (old == compare) ? val : old;
    return old;
}

// Slide 7：基于 CAS 重试循环合成原子取最大值
void atomic_max(int* addr, int x) {
    int old = *addr;
    while (x > old) {                          // 工程优化：若旧值已 >= x，零写操作直接返回！
        int prev = atomicCAS(addr, old, x);
        if (prev == old) return;               // CAS 命中提交，完成
        old = prev;                            // 利用 CAS 返回值刷新旧值，省去一次额外 load
    }
}
```

> **微架构细节剖析（Slide 8）**：x86 处理器是如何保证 `LOCK CMPXCHG` 或 `LOCK XADD` 在多核间原子的？早期处理器会拉高物理总线 `LOCK#` 引脚实施**总线锁**（Bus Lock），冻结全系统一切内存访问。而现代多核 CPU 几乎总是走**缓存行锁定**（Cache Locking）快路径：当目标地址位于可缓存内存且**完全落在单一缓存行内**（无跨行非对齐访问）时，核心通过 [Lecture 10](../10_cachecoherence/) 的 MESI 协议（或 [Lecture 11](../11_directorycoherence/) 的目录协议）发起 `BusRdX` / `GetM` 夺得该缓存行的 `M` 态独占权，并在本地 ALU 完成 RMW 之前暂缓或 NACK 所有外部对该缓存行的探听请求。唯有发生跨 64B 缓存行边界的非对齐访问（Split Lock）或访问不可缓存内存（UC）时，才会退化为代价高昂的全局总线锁——因此 Slide 8 特别强调原子操作必须作用在对齐且不重叠的地址上。

然而，硬件 `LOCK` 机制的物理边界也正暴露于此：**单条硬件原子指令一次最多锁定一个对齐内存字（或连续 16 字节双字）**。现实中的链表、队列、跳表和树横跨成百上千个离散分配的堆节点，没有任何主流 CPU 能用一条指令同时原子更新 `A->next` 和 `B->next` 这两个不连续地址（Slide 10）。正是这道硬件物理鸿沟，逼出了并发数据结构设计的两条主干演进路径：

| 核心并发困境 | 底层硬件与系统根因 | 朴素方案引发的灾难 | 架构级破局手段 |
| :--- | :--- | :--- | :--- |
| **1. 粗粒度锁串行墙** | 单把全局锁包裹多节点结构，无关区域也被互斥阻塞 | 多核并行度被 Amdahl 串行段彻底钉死 | **细粒度锁**（手递手、乐观锁、惰性锁、分片锁） |
| **2. 遍历期 RFO 写风暴** | 手递手锁每跳一步都对节点锁执行原子写 | 只读遍历沦为 $O(N)$ 次 MESI 缓存行失效与总线拥塞 | 乐观无锁遍历 + 二次验证 / **惰性逻辑标记**（`marked`） |
| **3. 阻塞与抢占雪崩** | 持锁线程发生缺页、OS 抢占或崩溃时无法释放锁 | 全系统其余活跃核永久停顿、优先级反转、锁护航 | **非阻塞无锁算法**（CAS + 逻辑状态机 + 协作 Helping） |
| **4. 多地址摘除撕裂** | 单字 CAS 无法同时原子校验 `A->next` 与 `B->next` | 并发 `delete(B)` + `insert(E)` 导致新节点被孤立丢失 | **Harris 指针 LSB 逻辑冻结** + 两阶段删除 |
| **5. ABA 与野指针 UAF** | 指针地址被分配器快速复用；解引用先于 CAS 发生 | 栈顶被篡改回过期节点或解引用已释放内存触发 `SIGSEGV` | **DWCAS 版本号**（解 ABA）+ **Hazard Pointers / EBR**（解 UAF） |

### 1.2 第一性原理直觉：进展保证层级与“无锁不等于无争用”

在深入具体数据结构之前，必须用最严格的形式化尺度界定并发算法的**进展保证**（Progress Guarantees，Slides 25–26）。假设共有 $P$ 个线程并发操作同一数据结构，对抗式调度器可以在任意一条机器指令边界任意暂停、减速或抢占任意子集的线程：

| 进展保证级别 | 严格数学定义 | 抗 OS 抢占 / 线程崩溃 | 是否免疫单个线程饥饿 | 典型代表 |
| :--- | :--- | :--- | :--- | :--- |
| **无等待**（Wait-Free） | 对**每一个线程** $t_i$，存在有限步上界 $B$，使其在自身执行至多 $B$ 步内必定完成 | **完全免疫** | **是**（强无饥饿） | 硬件单指令 `LOCK XADD`、SPSC 队列、Lazy List 的 `contains()` |
| **无锁**（Lock-Free） | 只要全系统继续执行，**至少存在某一个线程** $t_j$ 在有限步内完成操作（系统级前进） | **完全免疫** | **否**（个别线程可能反复 CAS 失败而饥饿） | CAS 循环 `atomic_max`、Treiber 栈、Michael-Scott 队列、Harris 链表 |
| **无障碍**（Obstruction-Free） | 仅当某个线程 $t_i$ 在足够长窗口内**孤立执行**（他核全停）时，保证在有限步内完成 | 免疫单核停顿，但**不抗活锁** | **否**（双核竞争可互相回滚陷入 Livelock） | 无争用管理器的早期软件事务内存（STM） |
| **阻塞**（Blocking） | 存在某种调度交错，使**单个被暂停的线程**无限期阻止其他所有活跃线程完成操作 | **脆弱**（引发锁护航与优先级反转） | 取决于锁公平性（如 MCS 队列锁无饥饿，但仍属阻塞） | 全局锁、手递手锁、**所有自旋锁**（Spinlock）与互斥锁 |

<div class="intuition-box" markdown="1">
<div class="box-label">第一性原理直觉 · 彻底破除关于 Lock-Free 的三大工程迷思</div>

1. **迷思一：“自旋锁不调用操作系统 sleep，所以它是非阻塞的？”——错！**
   Slide 25 明确指出：**任何使用锁的算法都是阻塞算法，与锁内部采用自旋（Spinning）还是挂起（Preemption/Blocking）毫无关系**。只要持锁线程 $T_0$ 在临界区内被 OS 换出或触发缺页中断，其他在自旋锁上空转的线程即便跑满 $100\%$ CPU，也无法完成任何数据结构操作——系统整体进展归零。
2. **迷思二：“无锁算法消除了争用，因此一定比锁更快？”——错！**
   在 MESI 写失效缓存一致性协议下，无论是加锁写 `lock->flag` 还是无锁执行 `CAS(&top, old, new)`，底层都必须发射 **`BusRdX`（RFO）** 将目标缓存行拉入本地 `M` 态并作废其他所有核心的副本。高争用下，16 个核心同时猛砸栈顶 `top` 的 CAS 循环同样会触发剧烈的**缓存行乒乓**（Cache-Line Bouncing），甚至因为每次 CAS 失败都要废弃已完成的前置计算并重跑整段重试循环，在吞吐和功耗上输给带退避的队列锁（如 MCS 锁）。
3. **迷思三：“无锁意味着每个线程都能快速完成？”——错！**
   Slide 26 特别提醒：Lock-Free 只承诺**全局吞吐必然前进**（每当线程 A 的 CAS 失败，必然意味着某个线程 B 的 CAS 刚刚成功提交），却**不保证任何特定线程不会饥饿**。
</div>

---

## 二、细粒度锁的四阶演进与缓存一致性开销剖析

### 2.1 从无保护竞态到单全局锁：为什么并发插入会静默丢节点？（Slides 11–15）

以有序单链表（节点按 `value` 升序排列）作为全讲的基准测试床。观察 Slide 11–13 的无锁裸奔代码：当前链表为 `3 -> 5 -> 10 -> 11 -> 18`，线程 `T1` 执行 `insert(6)`，线程 `T2` 并发执行 `insert(7)`：

```text
初始链表:  [3] ---> [5] ---> [10] ---> [11] ---> [18]

时刻 t1:  T1 遍历停在 prev = [5], cur = [10]; 构造新节点 [6]->next = [10]
时刻 t2:  T2 遍历同样停在 prev = [5], cur = [10]; 构造新节点 [7]->next = [10]
时刻 t3:  T1 写入 prev->next = [6]  -->  [5] -> [6] -> [10]
时刻 t4:  T2 写入 prev->next = [7]  -->  [5] -> [7] -> [10]   (覆盖了 T1 的写入!)

灾难结果:  节点 [6] 被彻底孤立（静默丢失且内存泄漏），insert(6) 却返回成功！
```

**方案 1：单全局锁**（Per-List Coarse-Grained Lock，Slides 14–15）只需在 `List` 结构中加一把 `Lock`，在 `insert` 与 `delete` 入口加锁、出口解锁。它的优点是正确性一目了然、空间开销仅 1 把锁且绝无死锁；致命伤在于**过度保守的串行化**——即便 `T1` 正在修改表头附近的值 `4`、`T2` 正在修改表尾附近的值 `9999`，两者物理访问完全不相交，却被迫排成一列串行执行。

### 2.2 手递手锁（Lock Coupling）的并发交错、死锁免疫证明与硬件暗账（Slides 16–22）

**方案 2：手递手锁**（Hand-over-Hand Locking / Lock Coupling）为每个 `Node` 配备独立锁 `Node->lock`。线程沿链表向下遍历时，**像攀岩换手一样始终维持相邻两节点锁的重叠交接**：必须先成功握住后继节点 `cur->lock`，才允许松开前驱节点 `old_prev->lock`。

追踪 Slides 17–20 的经典并发场景——`T0` 执行 `delete(11)`，`T1` 紧随其后执行 `delete(10)`：

```text
初始链表:  [3] ---> [5] ---> [10] ---> [11] ---> [18]

时刻 t1:  T0 一路手递手前进，当前同时持有 lock(10) 与 lock(11)（prev=10, cur=11）。
时刻 t2:  T1 从表头出发，顺利拿到 lock(3) -> lock(5) -> 释放 lock(3)，
          紧接着尝试 lock(10) —— 因 T0 正握着 lock(10)，T1 安全阻塞在节点 [10] 门前！
时刻 t3:  T0 安心将 [10]->next 改指向 [18]，释放 lock(10) 与 lock(11)，并 delete [11]。
时刻 t4:  T1 立刻获得 lock(10)（此时 [10]->next 已是最新的 [18]！），
          将 [5]->next 改指向 [18]，释放 lock(5) 与 lock(10)，并 delete [10]。

最终链表:  [3] ---> [5] ---> [18]   (两次并发删除严格可线性化，零野指针、零断链!)
```

下面从形式化安全与微架构性能两个维度深度剖析 Slide 21–22 的手递手锁实现：

1. **死锁免疫的严格偏序证明（Slide 22）**：
   设链表中所有节点沿指针方向构成严格全序 $v_0 \prec v_1 \prec \dots \prec v_k$（其中 $v_0$ 为 `list->lock`，随后是 `head` 及各节点）。观察 Slide 21 的加锁序列：`list->lock` $\rightarrow$ `prev->lock` $\rightarrow$ `cur->lock`，循环每一步都是先释放 `old_prev->lock`，再以 `prev < cur` 的方向获取下一节点的 `cur->lock`。因此，全系统**等待图**（Wait-For Graph）中每一条有向边 $(L_a \to L_b)$ 都严格满足拓扑序 $a \prec b$。**有向无环图（DAG）不可能存在环路**，从数学上彻底杜绝了循环等待死锁。

2. **被代码表象掩盖的 MESI 缓存一致性暗账（Slide 22）**：
   在单线程遍历长度为 $N$ 的有序链表时，平均查找需要访问 $N/2$ 个节点，且**全部为只读加载**——在 MESI 协议下，高频访问的表头节点稳定驻留在所有核心 L1D Cache 的 **`S`（Shared）共享态**，多核完全并行命中、零总线流量。
   一旦引入手递手锁，遍历经过的每一个节点都必须执行 `lock(cur->lock)` 与 `unlock(old_prev->lock)`。**每一次加锁与解锁都是写操作（甚至含 `LOCK` RMW）**！设平均遍历步数为 $\bar{k} \approx N/2$，则单次操作触发的缓存行所有权写迁移（RFO）高达：
   $$C_{\text{RFO, HOH}} = 2 \cdot (\bar{k} + 1) \approx N + 2 \text{ 次独占写}$$
   所有并发线程都在表头前几个节点上疯狂抢夺 `M` 态独占权，把原本并行的只读前缀查找退化成激烈的**表头锁护航与缓存行乒乓**！此外，每个节点嵌入一把锁还会带来巨大的**空间膨胀**（例如 `pthread_mutex_t` 在 Linux x86-64 上占 40 字节，远超 `int value + Node* next` 的 16 字节 payload，直接导致缓存容量有效减半并诱发相邻节点伪共享）。

### 2.3 细粒度锁四阶演进与中间粒度折中

为了消除手递手锁在遍历路径上的 $O(N)$ 写失效灾难，并发算法界将其继续推进了两个关键阶梯——**乐观锁**（Optimistic）与**惰性锁**（Lazy），并在工程上配合**粒度折中**方案（Slide 22 思考题）：

| 同步方案 | 遍历期是否加锁 | 遍历期 MESI 写失效次数 | 额外元数据开销 | 死锁风险 | 核心工程权衡 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. 单全局锁**（Coarse-Grained） | 入口加 1 把全局锁 | 1 次 RFO（全局唯一热点） | 全表 1 个 `Lock` | 无（单锁） | 代码最简，但跨区操作完全串行化 |
| **2. 手递手锁**（Hand-over-Hand） | 每走一步锁 `cur`、放 `old_prev` | **$O(N)$ 次 RFO 写操作** | 每节点 1 个 `Lock` | 无（头向尾偏序） | 并行度受表头写乒乓吞噬；空间膨胀严重 |
| **3. 乐观锁**（Optimistic） | **不加锁遍历**；定位后锁 `prev`/`cur` 并二次遍历校验可达性 | 仅定位处 2 次加锁（$O(1)$） | 每节点 1 个 `Lock` | 无（先 `prev` 后 `cur`） | 消除遍历写失效，但每次操作须扫描链表 **2 遍** |
| **4. 惰性锁**（Lazy） | **不加锁遍历**；锁 `prev`/`cur` 后 $O(1)$ 校验 `marked` 位 | 修改仅 2 次加锁；`contains()` **零写操作** | 每节点 `Lock` + 1-bit `marked` | 无（先 `prev` 后 `cur`） | `contains()` 达到 **Wait-Free**；删除分逻辑标记与物理摘除两步 |
| **5. 分片 / 分块锁**（Lock Striping / Chunked） | 按哈希桶或每 $B$ 个节点共用 1 把锁 | $O(N/B)$ 或 $O(1)$ | 每 $B$ 节点 1 个 `Lock` | 按桶/块序加锁无死锁 | **Slide 22 中间粒度折中**：以可控并行度折中换取锁数量与 RFO 暴降 $B\times$ |

> **与 [Lecture 07](../07_progperf1/) 任务粒度权衡的深层同构（Slide 22）**：在任务调度中，任务切得太粗导致负载不均，切得太细导致调度开销淹没计算；在锁设计中，锁粒度太粗导致串行争用，粒度太细（每节点一锁）则导致锁元数据膨胀与 $O(N)$ 加解锁开销淹没数据访问。**分块链表**（Unrolled Linked List，每个锁保护 16–64 个连续元素块）或**哈希分桶锁**（Lock Striping，如 Java `ConcurrentHashMap` 早期分段锁）正是通过选择最优块大小 $B$ 落在性能曲线的甜点区。

---

## 三、无锁队列演进：从零 CAS 的 SPSC 到 Michael-Scott MPMC

迈入无锁编程的世界，最容易建立直觉的起点不是直接写复杂的 CAS 状态机，而是先看清**当所有权严格划分时，甚至不需要任何 CAS 指令就能实现 Wait-Free**（Slides 27–29），然后再观察放宽线程数约束后，为何必须引入哨兵节点与协作帮助机制（Slide 41）。

### 3.1 单生产者单消费者（SPSC）有界与无界队列（Slides 27–29）

#### 1. 有界环形缓冲区（Slide 27）

当且仅当**唯一生产者**调用 `push()`、**唯一消费者**调用 `pop()` 时，`head` 仅由消费者写入、`tail` 仅由生产者写入，数据槽 `data[tail]` 在推进 `tail` 之前仅归生产者独占，在读取 `head` 之前仅归消费者独占：

```cpp
// Slide 27：有界 SPSC 环形队列（生产级需补充 std::atomic 内存序与缓存行对齐！）
struct alignas(64) SPSCQueue {
    int data[N];
    alignas(64) std::atomic<int> head{0};  // 独占 64B 缓存行，彻底杜绝 head/tail 伪共享!
    alignas(64) std::atomic<int> tail{0};  // 仅生产者写，消费者只读
};

bool push(SPSCQueue* q, int value) {
    int t = q->tail.load(std::memory_order_relaxed);      // 只有自己写 tail，relaxed 足够
    int next_t = (t + 1) % N;
    // 队列满判定：预留 1 个空槽位区分“满”与“空”（有效容量 N - 1）
    if (next_t == q->head.load(std::memory_order_acquire))
        return false;
    q->data[t] = value;                                   // 1. 先写载荷数据
    q->tail.store(next_t, std::memory_order_release);     // 2. release 保证数据写入先于 tail 可见!
    return true;
}

bool pop(SPSCQueue* q, int* value) {
    int h = q->head.load(std::memory_order_relaxed);      // 只有自己写 head，relaxed 足够
    if (h == q->tail.load(std::memory_order_acquire))     // acquire 与生产者的 release 配对
        return false;                                     // 队列为空
    *value = q->data[h];                                  // 1. 先读载荷数据
    q->head.store((h + 1) % N, std::memory_order_release);// 2. release 保证读完后再归还槽位!
    return true;
}
```

<div class="callout" markdown="1">
<strong>落地必踩的两大微架构陷阱（衔接 Lecture 08 与 Lecture 20）</strong>

1. **伪共享（False Sharing）陷阱**：若像 Slide 27 原版那样把 `int head; int tail;` 紧挨着放在同一 64 字节缓存行中，生产者每次更新 `tail` 都会使消费者核心缓存的 `head` 缓存行失效，反之亦然，吞吐量可能暴跌 $5\times \sim 10\times$！使用 `alignas(64)` 将 `head` 与 `tail` 隔离到独立缓存行是高性能 SPSC 队列（如 DPDK/LMAX Disruptor）的标配。
2. **弱序 CPU（ARMv8 / Apple Silicon / RISC-V）重排陷阱**：Slide 27 底部注脚提醒“暂且假设顺序一致性”。在真实弱序处理器上，若不加 `release`/`acquire` 内存序，CPU 或编译器可能把 `q->tail = next_t` 重排到 `q->data[t] = value` 之前执行，导致消费者观测到新 `tail` 却读出未初始化的旧脏数据！详见 [Lecture 20](../20_consistency/)。
</div>

#### 2. 无界 SPSC 链表队列与“单端延迟回收”巧思（Slides 28–29）

如果队列容量无法预知，如何用链表实现零锁、零 CAS 且**彻底免疫内存回收竞态**的 SPSC 队列？Slide 28 引入的 Dr. Dobb's 经典设计采用了**三指针 + 永存哑元哨兵**架构：`head`、`tail`、`reclaim`，其中 `init()` 分配一个初始哑元节点 `D` 使 `head = tail = reclaim = D`。

它的神来之笔在于两点不变量：
- **`head` 永远指向队首有效元素的前驱节点**（即上一轮刚被消费掉的旧节点充当新哨兵），真正要弹出的值在 `head->next->value`。
- **所有节点的 `new` 分配与 `delete` 回收全部由生产者线程独自承担！** 消费者在 `pop()` 时只做 `head = head->next`，绝不调用 `delete`；生产者每次 `push()` 时，顺手把 `reclaim` 追赶到 `head` 之前的已消费节点全部批量释放：

```text
=== Slide 29 无界 SPSC 队列完整状态演进追踪 ===

(1) init():          reclaim, head, tail --> [D | next=NULL]

(2) push(3), push(10):
                     reclaim, head --> [D] ---> [3] ---> [10 | next=NULL] <-- tail

(3) pop() 返回 3:    消费者读 head->next->value (=3)，前移 head 至 [3]
                     reclaim --> [D] ---> [3] ---> [10 | next=NULL] <-- tail
                                           ^
                                          head (此时 [D] 已绝对不可被消费者再访问!)

(4) pop() 返回 10:   消费者读 head->next->value (=10)，前移 head 至 [10]
                     reclaim --> [D] ---> [3] ---> [10 | next=NULL] <-- head, tail

(5) pop() 返回 false: 因 head == tail，安全判定为空（注意 [10] 仍留在链表中充当哨兵!）

(6) push(5) 触发延迟回收:
                     先链接 [10]->next = [5]，推进 tail = [5]；
                     再执行 while (reclaim != head) 释放 [D] 与 [3]！
                     最终状态:  reclaim, head --> [10 (新哨兵)] ---> [5 | next=NULL] <-- tail
```

**为何这套回收逻辑绝对不会发生 Use-After-Free？** 因为消费者只访问 `head` 及 `head->next` 之后的节点，而 `head` 单调向前移动；生产者的 `while (q->reclaim != q->head)` 循环在抵达当前 `head` 的前一刻严格止步——**`reclaim` 区间内的所有节点都严格位于 `head` 的历史后方**，消费者永远不可能再解引用它们！同时，分配与释放在同一线程内完成，也彻底避免了跨核堆分配器的锁争用与远程释放开销。

### 3.2 多生产者多消费者（MPMC）：Michael-Scott 无锁队列（Slide 41）

当线程模型放宽到多生产者、多消费者（MPMC）时，SPSC 的单写者假设崩塌，必须使用 Slide 41 首推的经典算法——**Michael & Scott (1996) 无锁队列**。理解该算法必须抓牢两大核心设计支点：

#### 支点一：为什么必须引入永不为空的哑元哨兵节点（Dummy Sentinel）？

假如不设哨兵，空队列用 `head == NULL && tail == NULL` 表示。考虑队列**仅剩最后一个元素 `X`**（`head == tail == X`）时，生产者 $T_p$ 并发执行 `enqueue(Y)`、消费者 $T_c$ 并发执行 `dequeue()`：
- $T_c$ 既要把 `head` 置为 `NULL`，又必须**同时**把 `tail` 置为 `NULL`；
- $T_p$ 既要修改 `X->next = Y`，又必须**同时**推进 `tail = Y`。
这要求原子地协同修改三个分散内存地址，单字硬件 CAS 根本无法实现！引入永存哑元哨兵后，队列链表**永远至少包含 1 个节点**，`head` 与 `tail` 永不为 `NULL`：`enqueue` 只在链表尾部操作 `tail->next` 与 `tail`，`dequeue` 只将 `head` 原子前移至 `head->next`（让刚读出数据的节点晋升为新哨兵，随后延迟回收旧哨兵），彻底解耦了空队列边界。

#### 支点二：`enqueue` 两步非原子性与 `tail` 滞后的协作帮助（Helping）

`enqueue(val)` 必然包含两步无法合并的内存更新：
1. **Step 1（线性化点：挂接新节点）**：`CAS(&tail->next, NULL, node)`
2. **Step 2（推进尾指针）**：`CAS(&q->tail, tail, node)`

在 Step 1 完成之后、Step 2 执行之前，`q->tail` 会短暂**滞后于真实表尾**（Lagging Tail）。如果此时发起入队的线程 `T1` 被操作系统抢占，其余线程怎么办？追踪以下精确交错：

```text
初始队列:  head --> [D | next=NULL] <-- tail

时刻 t1:  T1 执行 enqueue(10)：分配 N1(10)，读 tail = D, next = D->next (= NULL)。
时刻 t2:  T1 执行 Step 1: CAS(&D->next, NULL, N1)  -->  成功!
          此时内存拓扑（tail 滞后!）:
          head --> [D | next=N1] ---> [N1(10) | next=NULL]
                     ^
                    tail (尚未推进!)
时刻 t3:  T1 在执行 Step 2 前被操作系统长时间挂起！

时刻 t4:  T2 执行 enqueue(20)：读 tail = D, 读 next = D->next (= N1 != NULL)!
          >>> 若无 Helping 机制: T2 只能干等 T1 苏醒，算法退化为阻塞算法!
          >>> Michael-Scott Helping 机制:
              T2 观测到 next != NULL，主动替 T1 执行 CAS(&q->tail, D, N1) --> 成功!
          队列变为: head -> [D] -> [N1(10) | next=NULL] <-- tail (已被 T2 推正!)

时刻 t5:  T2 进入下一轮循环：读 tail = N1, next = NULL，
          依次完成 CAS(&N1->next, NULL, N2) 与 CAS(&q->tail, N1, N2)，成功返回!

时刻 t6:  很久以后 T1 苏醒，执行它原本的 Step 2: CAS(&q->tail, D, N1) --> 失败!
          T1 无需重试！因为 Step 1 已完成提交，CAS 失败恰好证明他人已帮自己推进了 tail，直接返回！
```

以下是包含 `enqueue` 与 `dequeue` **双向协作帮助**的 Michael-Scott 队列核心实现：

```cpp
void enqueue(MSQueue* q, int value) {
    Node* node = new Node{value, nullptr};
    while (true) {
        Node* tail = q->tail.load(std::memory_order_acquire);
        Node* next = tail->next.load(std::memory_order_acquire);
        if (tail == q->tail.load(std::memory_order_acquire)) {  // 一致性快照校验
            if (next == nullptr) {                              // tail 确实位于真实末尾
                if (tail->next.compare_exchange_strong(next, node)) {
                    // Step 1 成功即到达线性化点；Step 2 尽力推进，失败无妨
                    q->tail.compare_exchange_strong(tail, node);
                    return;
                }
            } else {
                // Helping：tail 滞后，主动协助停滞线程向后推进一步
                q->tail.compare_exchange_strong(tail, next);
            }
        }
    }
}

bool dequeue(MSQueue* q, int* result) {
    while (true) {
        Node* head = q->head.load(std::memory_order_acquire);
        Node* tail = q->tail.load(std::memory_order_acquire);
        Node* next = head->next.load(std::memory_order_acquire);
        if (head == q->head.load(std::memory_order_acquire)) {  // 一致性快照校验
            if (head == tail) {
                if (next == nullptr)
                    return false;                               // 队列真正为空
                // 队列非空但 tail 滞后于 head：必须先帮推进 tail，严防 head 越过 tail!
                q->tail.compare_exchange_strong(tail, next);
            } else {
                // 关键顺序：必须在 CAS 推进 head 之前读出 next->value!
                // 一旦 head 推进，next 成为新哨兵，可能瞬间被其他消费者出队并回收!
                *result = next->value;
                if (q->head.compare_exchange_strong(head, next)) {
                    retire(head);                               // 延迟安全回收旧哨兵
                    return true;
                }
            }
        }
    }
}
```

> **安全闭环提示**：上面展示的裸指针版本聚焦于算法拓扑与 Helping 协议；在生产级 C++ 实现中，`head`、`tail` 与 `next->value` 的解引用同样面临下节剖析的 **ABA 与 UAF 风险**，必须搭配 **DWCAS / Hazard Pointers / EBR** 之一才构成完整内存安全闭环。

---

## 四、Treiber 无锁栈、ABA 灾难与三大内存回收体系

### 4.1 Treiber 无锁栈与 ABA 问题的两种致命交错（Slides 30–31）

Slide 30 给出了最直观的无锁栈（Treiber Stack）雏形：`push` 用 `CAS(&s->top, old_top, n)` 压入新节点，`pop` 读取 `old_top = s->top` 与 `new_top = old_top->next`，再用 `CAS(&s->top, old_top, new_top)` 弹出栈顶。看似天衣无缝，却隐藏着并发编程史上最著名的逻辑陷阱——**ABA 问题**。

许多初学者误以为“节点被弹出后又以同一地址压回”是极小概率的理论构造。恰恰相反，现代高性能内存分配器（如 `jemalloc`、`tcmalloc`、内核 slab 及应用层对象池）为了极致 L1 缓存热度，普遍采用 **LIFO（后进先出）线程本地 Free-List**——**刚被 `delete` 的节点地址在下一次 `new` 时几乎以近 $100\%$ 的概率被立刻重新分配出来**！这导致 ABA 在高并发栈/队列上会高频必然触发，并造成两种截然不同但同样致命的破坏：

#### 交错 A：静默丢失节点（Lost Node，对应 Slide 31）

```text
初始栈:   top --> [A | next=B] ---> [B | next=C] ---> [C | next=NULL]

时刻 t1:  T0 进入 pop(): 读 old_top = A, 读 new_top = A->next (= B)，随后在 CAS 前被抢占!
时刻 t2:  T1 执行 pop() 弹出 A (栈变为 top -> B -> C)，并修改 A->value = 42。
时刻 t3:  T1 执行 push(D) (栈变为 top -> D -> B -> C)。
时刻 t4:  T1 执行 push(A) 重新压入地址 A (或释放 A 后分配新节点恰好复用地址 A):
          当前栈结构: top --> [A | next=D] ---> [D | next=B] ---> [B] ---> [C]
时刻 t5:  T0 苏醒，执行 CAS(&s->top, old_top=A, new_top=B):
          硬件比对 *(&s->top) == A  ==>  位模式完全相等，CAS 成功!
          s->top 被强行改写为 B!

最终灾难:  top --> [B] ---> [C]   (刚入栈的节点 [D] 被永久孤立丢失!)
```

#### 交错 B：野指针复活（Freed-Node Resurrection，Free-List 复用场景）

```text
初始栈:   top --> [A | next=B] ---> [B | next=C] ---> [C | next=NULL]

时刻 t1:  T0 进入 pop(): 读 old_top = A, 读 new_top = B，随后挂起!
时刻 t2:  T1 执行 pop() 弹出 A 并归还 free-list (栈变为 B -> C)。
时刻 t3:  T1 执行 pop() 弹出 B 并彻底 free(B) 销毁内存 (栈变为 C)。
时刻 t4:  T1 执行 push(99): 分配器从 LIFO free-list 复用地址 A!
          T1 设 A->next = C 并成功压栈: top --> [A | next=C] ---> [C]
时刻 t5:  T0 苏醒，执行 CAS(&s->top, A, B)  ==>  成功将栈顶指向已被销毁的野内存 [B]!

最终灾难:  top --> [B (已释放/已被复用作其他对象!)] —— 后续所有线程读写野内存导致崩溃或静默内存腐化!
```

### 4.2 双宽 CAS（DWCAS）解 ABA 与计数器回绕量化分析（Slides 32–33）

解决 ABA 的经典思路是**引入单调递增的版本号计数器**（Slide 32）：把栈顶状态扩展为二元组 `{Node* top, uint64_t pop_count}`，每次 `pop` 成功都原子地将 `top` 换为 `new_top` **并且**将 `pop_count` 加 $1$。于是只要期间发生过任意一次 `pop`，即便地址 `A` 再度回到栈顶，`pop_count` 必然已不等于 `T0` 最初读到的旧值，CAS 必定失败重试。

然而，硬件实现层面有一个极易混淆的架构概念区分（Slide 33）：

![Slide 33：x86 架构宽比较交换指令 cmpxchg8b 与 cmpxchg16b 说明——区别于可操作两个不连续地址的理论 DCAS，x86 要求将指针与版本号计数器打包为连续对齐的 8 字节或 16 字节内存块，用单条宽 CAS 指令原子更新](/assets/images/17_lockfree_s33.png)

- **DCAS**（Double Compare-And-Swap）：在**两个任意不连续的内存地址**上同时原子执行 CAS（Slide 32 伪代码写法）。主流商业 CPU（x86-64、ARMv8）**均不提供**硬件 DCAS（缓存一致性协议下同时锁两条任意缓存行会极大复杂化死锁防患）。
- **DWCAS**（Double-Width / Wide Compare-And-Swap）：在**单个连续对齐的双倍字宽地址**上执行原子 CAS。x86 提供 `cmpxchg8b`（8 字节，用于 32 位系统打包 32-bit 指针 + 32-bit 计数）和 `cmpxchg16b`（16 字节，用于 64 位系统打包 64-bit 指针 + 64-bit 计数，**硬性要求 16 字节内存对齐** `alignas(16)`）；ARMv8.1 则提供 `CASP`（Compare and Swap Pair）指令。此外，部分 64 位系统也会借用 x86-64 规范虚拟地址未使用的顶部 16 比特做“单字指针打标”（Pointer Tagging），但仅有 16-bit（$65536$ 次）的极短回绕周期，在高吞吐栈上极度危险！

**计数器位宽回绕时间定量推导**：
设版本号位宽为 $W$ bits，系统最高并发 `pop` 吞吐率（受单缓存行 RFO 延迟限制，现代多核约 $10^7 \sim 10^8\text{ ops/s}$，保守取极端上界 $R = 10^9\text{ ops/s}$），则计数器回绕回相同值所需的最短时间 $T_{\text{wrap}}$ 为：
$$T_{\text{wrap}} = \frac{2^W}{R}$$
- **16-bit 指针高位 Tag**（$W = 16$）：$T_{\text{wrap}} = \frac{65536}{10^8} \approx \mathbf{0.65\text{ ms}}$ —— 极易在一次普通 OS 时间片抢占（1–10 ms）内完整回绕，生产环境严禁单独用于高频无锁栈！
- **32-bit 计数器**（$W = 32$，如 `int pop_count`）：在 $R = 10^8\text{ ops/s}$ 下 $T_{\text{wrap}} \approx \mathbf{42.9\text{ s}}$（$R = 10^9$ 下仅 $4.3\text{ s}$）——长时间休眠的线程仍存在非零回绕风险。
- **64-bit 计数器**（$W = 64$，`cmpxchg16b`）：即使按 $R = 10^9\text{ ops/s}$ 满负荷连续冲击，
  $$T_{\text{wrap}} = \frac{2^{64}}{10^9} \approx 1.84 \times 10^{10}\text{ s} \approx \mathbf{584.9\text{ 年}}$$
  在工程物理寿命内可视为严格永不回绕。

### 4.3 切分两个正交缺陷：为什么 DWCAS 绝对救不了 Use-After-Free？（Slides 34–35）

阅读 Slide 34 时，务必在脑中画下一道清晰的隔离墙：**ABA 与 Use-After-Free（UAF）是两个完全正交的问题！**

观察 Slide 34 的带计数器 `pop()` 代码：
```cpp
Stack old;
old.pop_count = s->pop_count;
old.top = s->top;
if (old.top == NULL) return NULL;
Stack new_stack;
new_stack.top = old.top->next;   // <--- 致命隐患：解引用发生在 DWCAS 之前！
new_stack.pop_count = old.pop_count + 1;
if (doubleword_compare_and_swap(&s, &old, new_stack)) {
    int value = old.top->value;
    delete old.top;              // <--- 物理归还堆内存！
    return value;
}
```
就算你用了 128 位 `cmpxchg16b` 彻底根除了 ABA，在 `T0` 读出 `old.top = A` 后、准备执行 `old.top->next` 的瞬间，`T1` 可能已经把 `A` 弹出并调用 `delete A`（甚至触发分配器 `munmap` 将该页归还操作系统）。当 `T0` 苏醒解引用 `old.top->next` 时，**根本走不到 DWCAS 那一行就直接触发 `SIGSEGV` 段错误崩溃**！

由此引出 Slide 35 的核心内存安全回收机制——**险象指针**（Hazard Pointers，Maged Michael 2004）：
1. 每个线程在全局可读数组中维护少量槽位 `HP[tid]`，在解引用任何共享节点指针前，先把该指针写入自己的 `HP[tid]`，向全系统广播“我正在读此节点，禁止物理释放”。
2. 当某线程逻辑摘除节点后，**绝不立刻 `delete`**，而是放入本线程私有的 `retireList`；当 `retireListSize` 达到阈值（例如 $2 \cdot T \cdot K$，$T$ 为线程数，$K$ 为每线程 HP 数）时，批量扫描所有线程的 `HP` 集合，仅物理 `delete` 那些**未出现在任何线程 HP 槽位中**的退役节点。

> **深度审计：Slide 35 教学代码中的三个隐藏竞态漏洞**
> Slide 35 为课堂讲解简化了实现，若直接照搬到生产环境依然会崩溃，原因是缺失了三处工业级必选动作（完整修复代码与正确性证明见文末**自测题 4**）：
> 1. **缺失“宣告后二次验证”**（Publish-then-Validate）：在 `old.top = s->top` 之后、`hazard = old.top` 之前，节点可能已被他核摘除并扫描完 `HP` 数组释放掉了；因此写入 `hazard` 后必须重新检查 `s->top == old.top`，若已变化则绝不可解引用，立即重试！
> 2. **缺失 StoreLoad 全屏障**：即便加上二次验证，在 x86-TSO（Store Buffer）与 ARM 弱序硬件上，“写 `hazard`”与“重读 `s->top`”会被处理器重排（Store-Load Reordering），必须在两者间插入 `std::memory_order_seq_cst`（硬件生成 `MFENCE` 或 `XCHG`）。
> 3. **成功分支漏清 `hazard`**：Slide 35 第 1082 行 `return value;` 前未将 `hazard` 重置为 `NULL`，会导致刚释放的指针长期霸占 HP 槽位无法被自己或他人回收。

### 4.4 三大无锁内存回收方案全景对比：DWCAS vs Hazard Pointers vs EBR

在工业界落地无锁数据结构时，开发者通常在以下三套内存管理体系中择一组合：

| 对比维度 | DWCAS + 类型稳定池（Type-Stable Free-List） | 险象指针（Hazard Pointers, Michael 2004） | 基于纪元的回收（EBR / RCU, Fraser 2004） |
| :--- | :--- | :--- | :--- |
| **核心机制** | `{ptr, 64-bit tag}` 16B 对齐原子更新；退役节点永不归还 OS，留在固定类型对象池复用 | 每线程维护 $K$ 个全局可见 `HP[tid][k]`；解引用前执行“写 HP → StoreLoad 屏障 → 二次校验” | 维护全局纪元 `global_epoch`（常模 3 循环配 3 个 limbo 列表）；线程进出操作时登记/注销局部 epoch |
| **解决 ABA？** | **是**（64-bit 版本号彻底杜绝误判） | **间接解决**（被 HP 保护的节点绝不被回收复用，从根源阻断地址重用） | **间接解决**（当前活跃纪元内可能被观测的节点绝不提前复用） |
| **解决 UAF（支持 `delete` 归还 OS）？** | **否！** 仅靠内存池永不 `munmap` 保底不崩溃（但读取期间字段仍可能被并发复写） | **是！** 未被任何线程 HP 保护的退役节点可直接安全 `delete` 归还 OS | **是！** 所有活跃线程离开某历史纪元后，整批 `delete` 该纪元的 limbo 列表 |
| **遍历读路径屏障开销** | 极低（遍历无需屏障），但提交需 128-bit `LOCK CMPXCHG16B` | **高**：遍历每跳一个新节点都需写 HP + **一次全屏障 `MFENCE`** + 重读校验 | **极低**：每次数据结构 API 仅在入口/出口登记一次 epoch（$O(1)$ 摊销，遍历全程零屏障！） |
| **停滞线程引发的内存滞留上界** | 受限于类型池历史峰值（内存永不回缩） | **严格有界：$O(T \cdot K)$**（单线程挂起至多滞留 $K$ 个节点，其余数百万节点照常回收） | **无界增长（Non-Robust）！** 任一线程在操作中途被长久挂起，会钉死全局纪元并阻塞全系统回收直至 OOM |
| **典型工业落地** | 固定容量内核无锁 Free-List、对象池版 Treiber 栈 | Meta Folly `hazptr`、需容忍任意线程休眠/抢占的通用高可靠库 | Rust `crossbeam-epoch`、Linux 内核 RCU、超低延迟内存数据库索引 |

```text
=== 单次遍历访问路径 N1 -> N2 -> N3 的三种内存安全机制时间轴对比 ===

[1] DWCAS + 类型稳定池 (极低读开销，无法归还 OS 内存):
    load(head) -> read(N1->next) -> read(N2->next) -> LOCK CMPXCHG16B({ptr, tag}, {new, tag+1})

[2] Hazard Pointers (逐节点护航，高屏障成本，但滞留内存严格 <= O(T*K)):
    HP[t]=N1 -> [MFENCE] -> verify(head==N1) -> read(N1->next)
    HP[t]=N2 -> [MFENCE] -> verify(N1->next==N2) -> read(N2->next) ...

[3] Epoch-Based Reclamation (API 入口级批量护航，极高吞吐，但怕单线程卡死):
    enter_epoch(e) [1次屏障] -> read N1 -> read N2 -> read N3 -> exit_epoch()
    (当所有活跃线程局部纪元均越过 e-2 时，一次性批量 delete limbo[e-2] 全部节点!)
```

---

## 五、Harris 无锁链表：为什么删除比插入难一个数量级？

### 5.1 Insert-Only 的简洁与并发删除的拓扑撕裂（Slides 36–37）

如果一个链表**只支持插入、不支持删除**（Slide 36），实现无锁简直轻而易举：遍历找到目标位置 `prev` 后，在一个 CAS 循环中读取 `old_next = prev->next`，设置 `n->next = old_next`，执行 `CAS(&prev->next, old_next, n)` 即可——零加锁开销、零每节点锁存储开销。

然而一旦加入 `delete` 操作，单字 CAS 立即暴露出致命结构性裂痕（Slide 37）：

![Slide 37：无锁链表并发删除节点 B 与在 B 后插入节点 E 的竞态示意图——两条作用于不同内存地址（A->next 与 B->next）的 CAS 同时成功，导致 E 被挂在已脱离主链表的节点 B 上而静默丢失](/assets/images/17_lockfree_s37.png)

追踪上图展示的经典竞态：初始链表为 `A -> B -> C -> D`，线程 `T1` 执行 `delete(B)`，线程 `T2` 并发执行 `insert_after(B, E)`：

```text
初始链表:  [A] -----> [B] -----> [C] -----> [D]

时刻 t1:  T1 (delete B) 读取 prev = A, cur = B, succ = B->next (= C)
时刻 t2:  T2 (insert E after B) 读取 prev = B, old_next = C; 构造 E->next = C
时刻 t3:  T1 执行 CAS(&A->next, B, C)  -->  成功! (A->next 改为 C)
时刻 t4:  T2 执行 CAS(&B->next, C, E)  -->  成功! (B->next 依然是 C，T2 对 B 已遭摘除浑然不知!)

最终拓扑:  主链表:  [A] -------------------> [C] -----> [D]
                                              ^
           断链孤岛:        [B] -----> [E] ---+   <-- E 返回插入成功，却彻底从主链表蒸发!
```

同样地，若 `T1` 执行 `delete(B)` 而 `T2` 并发执行 `delete(C)`，两条作用于不同地址的 CAS（`&A->next: B -> C` 与 `&B->next: C -> D`）会双双成功，结果本应被删除的节点 **`C` 竟然依然稳稳留在主链表 `A -> C -> D` 中**！

**第一性原理诊断**：`delete(B)` 的正确性要求同时原子检验两个不连续地址的约束——`A->next == B` 且 **`B->next` 在摘除期间未被任何并发写修改**。既然硬件不提供双地址 DCAS，唯一出路就是**先把 `B->next` 原子地永久冻结为只读墓碑状态，再去摘除 `A->next`**！

### 5.2 Harris (2001) 两阶段原子删除：指针 LSB 逻辑标记与协作帮助

在 32 位或 64 位架构中，动态分配的 `Node` 结构体至少按 4 字节或 8 字节对齐，其合法内存地址的**最低有效位（LSB，bit 0）恒为 `0`**。Tim Harris (2001) 利用这一硬件对齐余量，将逻辑删除标记位直接嵌入 `next` 指针的 LSB 中：

```cpp
// Harris 指针 LSB 逻辑标记位工具（要求 alignof(Node) >= 2）
static inline Node* get_unmarked(Node* ptr) {
    return reinterpret_cast<Node*>(reinterpret_cast<uintptr_t>(ptr) & ~uintptr_t(1));
}
static inline Node* get_marked(Node* ptr) {
    return reinterpret_cast<Node*>(reinterpret_cast<uintptr_t>(ptr) | uintptr_t(1));
}
static inline bool is_marked(Node* ptr) {
    return (reinterpret_cast<uintptr_t>(ptr) & uintptr_t(1)) != 0;
}
```

> **为什么不能像 Lazy List 那样用独立的 `bool marked` 字段？**
> 在带锁的 Lazy List 中，`prev->lock` 与 `cur->lock` 充当了临界区保护伞，保证了修改 `next` 时不会有人并发改写 `marked`。而在**完全无锁**的 Harris 链表中，如果 `marked` 与 `next` 分居两个独立内存字，线程 `T2` 执行 `CAS(&B->next, C, E)` 时硬件根本无法顺带检验 `B->marked == false`！唯有将 `marked` 位与 `next` 地址塞进**同一个 64 位机器字**，才能让每一条修改 `B->next` 的硬件 CAS 天然携带“前提：`B` 未被逻辑删除（`LSB == 0`）”的原子守卫！

用记号 `<addr, mark>` 表示指针地址与 LSB 标记位，重放上述 `delete(B)` 与 `insert_after(B, E)` 竞态：

```text
初始链表:  [A | <B, 0>] ---> [B | <C, 0>] ---> [C | <D, 0>]

--- 阶段 1：逻辑删除（Logical Deletion，精确线性化点！）---
时刻 t1:  T1 定位 A->B->C，读取 B->next = <C, 0>
时刻 t2:  T2 准备在 B 后插入 E，读取 B->next = <C, 0>，构造 E->next = <C, 0>
时刻 t3:  T1 执行 CAS(&B->next, <C, 0>, <C, 1>)  -->  成功!
          当前状态:  [A | <B, 0>] ---> [B | <C, 1>] ---> [C | <D, 0>]
                     此时 B 已在逻辑上从集合消失，且 B->next 被永久冻结!

时刻 t4:  T2 执行 CAS(&B->next, <C, 0>, <E, 0>)  -->  必然失败!
          (内存中实际值为 <C, 1> != 期望值 <C, 0>)
          T2 立即察觉前驱 B 已被标记删除，放弃在 B 后插入，重新从表头 search()！

--- 阶段 2：物理摘除（Physical Unlink）与协作帮助（Helping）---
时刻 t5:  假设 T1 在 t3 后立刻被操作系统抢占挂起！
时刻 t6:  T2 重新执行 search() 遍历链表，途经 B 时发现 is_marked(B->next) == true:
          T2 主动替 T1 执行物理摘除: CAS(&A->next, <B, 0>, <C, 0>)  -->  成功!
          主链表立刻被清理为:  [A | <C, 0>] -------------------> [C | <D, 0>]
时刻 t7:  T2 定位到有效前驱 A 与后继 C，设 E->next = <C, 0>，
          执行 CAS(&A->next, <C, 0>, <E, 0>)  -->  成功!
          最终链表:  [A | <E, 0>] ---> [E | <C, 0>] ---> [C | <D, 0>]  (严格一致!)
```

**三项核心正确性不变量**：
1. **单点线性化**：节点 `B` 从数据结构中消失的精确逻辑瞬间是阶段 1 的 `CAS(&B->next, <C,0>, <C,1>)` 成功时刻；阶段 2 的物理摘除仅清理垃圾节点，任何路过的读/写线程在 `search()` 中均可代劳（保证即便 `T1` 崩溃，整个系统依然 Lock-Free）。
2. **链式守卫防前驱失效**：在阶段 2 物理摘除或执行插入时，`CAS(&A->next, <B, 0>, ...)` 的期望值同样要求 `A->next` 的 LSB 为 `0`。如果 `A` 自己也刚被另一线程逻辑删除（变为 `<B, 1>`），该 CAS 会立刻失败并回退重搜，绝不会把新节点挂到死节点 `A` 上。
3. **性能优化延伸**：Harris 原版在 CAS 失败或遇标记节点时常从头重搜；Slide 37 提及的 **Fomitchev & Ruppert (2004)** 通过引入临时反向指针（Backlink）与次级状态标记，允许线程在遇阻时仅局部回退一步而非从表头重来，进一步降低了长链表上的重试成本。

---

## 六、性能真相、常见陷阱与工程选型决策（Slides 38–41）

学完上述精巧的无锁技巧后，CMU 15-418 用 Slides 38–40 泼了一盆极其宝贵的“系统实证冷水”：**在真实多核硅片上，无锁算法并不自带性能光环**。

### 6.1 Hunt (2011) 性能与能耗实证启示（Slide 38）

Slide 38 引用了 Hunt (2011) *Characterizing the Performance and Energy Efficiency of Lock-Free Data Structures* 对队列（Queue）、双端队列（Deque）与链表（Linked List）的评测（以 `pthread_mutex` 为基准归一化运行时间）：
- **在链表上**：细粒度锁（`fg`）与无锁链表（`lf`）都大幅领先于单全局 `pthread_mutex`，但在中等争用与独占机器下，设计良好的细粒度锁（尤其是 Lazy List）往往能追平甚至反超无锁链表——因为无锁链表承担了额外的指针位掩码操作、Hazard Pointer 屏障或重搜重试成本。
- **在队列与双端队列上**：高核数强争用时，所有线程都挤压在 `head` 和 `tail` 这两个热点缓存行上疯狂 CAS，大量失败重试循环不仅拉高延迟，还会显著推高**每次操作的能耗**（无效自旋与 MESI RFO 广播都在烧电）。

### 6.2 工程选型铁律与延伸阅读导航（Slides 39–41）

<div class="callout" markdown="1">
<strong>系统架构师的并发选型决策树（Slides 39–40）</strong>

1. **优先考虑无共享 / 线程局部聚合 + 粗/细粒度锁的场景**：
   独占机器的 HPC 科学计算、图形渲染、批处理数据分析（活跃线程数 $\le$ 物理核数，极少 OS 抢占与缺页停顿）。此类场景下，**分片锁、读写锁或惰性细粒度锁**往往在吞吐、延迟和能效上与无锁持平甚至更快，而开发与验证成本低一个数量级。
2. **无锁数据结构不可替代的刚需场景**：
   多租户云主机、操作系统内核/驱动、硬实时音视频管线、异步信号处理程序（Signal Handler，严禁获锁防重入死锁）以及严重超额订阅（Oversubscription）服务。在这些环境中，缺页中断、优先级抢占、锁护航（Lock Convoying）或持锁崩溃会把阻塞锁的 P99/P999 尾延迟拖入深渊，唯有**非阻塞无锁结构**能守住系统级前向进展底线。
3. **落地三道生死检查门**：
   ① 是否已验证 `std::atomic<T>::is_lock_free()`？② 是否已在弱序架构（ARMv8/Apple Silicon）上用形式化配对（Release-Acquire / Seq-Cst）补齐内存屏障？③ 是否已同时封堵 **ABA** 与 **Use-After-Free** 两个正交漏洞？
</div>

![Slide 41：Lecture 17 延伸阅读经典文献清单，涵盖 Michael & Scott (1996) MPMC 无锁队列、Harris (2001) 无锁链表论文、Herb Sutter 的《Lock-Free Code: A False Sense of Security》以及工程常见陷阱文章](/assets/images/17_lockfree_s41.png)

> **Slide 41 课堂彩蛋与建议**：课件最后提到，许多学生喜欢把“手写无锁链表/跳表”当作课程期末项目，但实际上经典算法细节早已高度成熟且极易在内存回收/内存序上踩坑——在工程实践中，应当优先复用经过形式化验证和千万级压测的工业库（如 `folly`、`crossbeam`、`libcds`、`java.util.concurrent.ConcurrentSkipListMap`），将精力集中在真正决定系统瓶颈的数据划分、局部性与通信结构设计上。

---

## 七、工程自测与深度思考题

<details class="problem-details">
<summary>自测题 1：基于 CAS 合成 atomic_increment 与 lock（Slide 7）——进展级别与硬件原生 LOCK XADD 的本质差异</summary>
<div class="details-body" markdown="1">

**题目**：
1. 完成 Slide 7 的课堂练习：仅使用 `int atomicCAS(int* addr, int compare, int val)`，分别写出：
   - `int atomic_increment(int* addr, int x)`（支持正负有符号整数 `x`，返回修改前的旧值）；
   - `void lock(int* addr)`（假设 `0` 表示空闲、`1` 表示已加锁）。
2. 判定你写出的 `atomic_increment` 属于 **Wait-Free**、**Lock-Free** 还是 **Obstruction-Free**？它与 x86 硬件原生指令 `LOCK XADD`（`__sync_fetch_and_add`）在进展保证级别和微架构缓存流量上有何本质区别？
3. 上述基于 `atomicCAS` 的 `lock()` 存在什么严重缓存一致性性能问题？如何仅改动一行循环结构使其变为 [Lecture 16](../16_synchronization/) 中的 Test-and-Test-and-Set（TTS）自旋锁？

---

**解析与推导**：

1. **核心代码实现**：
```cpp
// 1) 基于 CAS 合成 fetch-and-add（支持有符号 x）
int atomic_increment(int* addr, int x) {
    int old = *addr;
    while (true) {
        int prev = atomicCAS(addr, old, old + x);
        if (prev == old) return old;  // 成功提交，返回修改前旧值
        old = prev;                   // 刷新快照重试
    }
}

// 2) 朴素 CAS 自旋锁（等价于 Test-and-Set 锁）
void lock_naive(int* addr) {
    while (atomicCAS(addr, 0, 1) != 0) {
        // 每次迭代都直接执行 CAS，即使锁被占用也在狂发 BusRdX!
    }
}
```

2. **进展保证级别辨析**：
   - `atomic_increment` 是严格 **Lock-Free（无锁）**，但**不是 Wait-Free（无等待）**！
     - **为何是 Lock-Free？** 线程 $T_i$ 的 `atomicCAS` 失败的唯一原因，是 `*addr` 的值在 `old` 读出之后已被某个其他线程 $T_j$ 成功改写——即至少存在 $T_j$ 取得了进展。因此全系统不可能停滞。
     - **为何不是 Wait-Free？** 对抗式调度下，若其他线程持续高频更新 `*addr`，每次恰好抢在 $T_i$ 的 CAS 前改变其值，$T_i$ 理论上可无限次失败而陷入**饥饿（Starvation）**，不存在有限步完成上界。
   - **与硬件 `LOCK XADD` 的差异**：单条硬件指令 `LOCK XADD` 无需软件重试循环，只要公平缓存一致性仲裁器在有限周期内授予该核 `M` 态所有权，指令一次性原子完成——它提供的是 **Wait-Free** 进展保证，且单次操作严格只触发 $1$ 次成功的 RFO 写事务，避免高争用下的 CAS 失败重试风暴。

3. **`lock_naive` 的一致性灾难与 TTS 修复**：
   - `lock_naive` 在等待期间不断调用 `atomicCAS(addr, 0, 1)`，即使 `*addr == 1`，x86 `LOCK CMPXCHG` 仍需要获取目标缓存行的 `M` 态独占权（RFO），引发全核总线失效风暴。
   - **TTS 修复**（先在本地 `S` 态只读自旋，观测到 `0` 后再发射 CAS）：
```cpp
void lock_tts(int* addr) {
    while (true) {
        while (*((volatile int*)addr) != 0) { /* 本地 L1 Shared 态零流量自旋 */ }
        if (atomicCAS(addr, 0, 1) == 0) return;
    }
}
```

</div>
</details>

<details class="problem-details">
<summary>自测题 2：Slide 21 手递手锁 insert() 课堂挑战与 Slide 23 二叉搜索树（BST）细粒度锁的隐藏死锁陷阱</summary>
<div class="details-body" markdown="1">

**题目**：
1. 回答 Slide 21 底部的课堂挑战：*"Challenge to students: there is a way to further improve the implementation of `insert()`. What is it?"* 请给出两项立竿见影的工程优化并证明其线程安全性。
2. 完成 Slide 23 的架构分析：将自顶向下的手递手锁（先锁父节点，再锁子节点，再释放父节点）应用到支持 `insert` 和 `delete` 的**二叉搜索树（BST）**上时，哪一种删除边界会打破“最多同时持 2 把锁”的简洁模式？请画出加锁偏序并指出一种极易写出**死锁**的错误实现。

---

**解析与推导**：

1. **Slide 21 `insert()` 的两项核心优化**：
   - **优化 A（哨兵头节点消除全局 `list->lock` 热点）**：在 `List` 初始化时创建一个永不删除的哨兵头节点（`head->value = INT_MIN`）。这样“插在表头之前”与“删除首节点”的特殊逻辑完全消失，`List->lock` 可以彻底移除——线程直接从 `lock(list->head->lock)` 起步，入口争用从 2 把锁降为 1 把。
   - **优化 B（`insert()` 终点无需持有 `cur->lock` 执行链接）**：当 `insert()` 定位到插入点（`cur == NULL || cur->value > value`）时，它**唯一写入的共享字段是 `prev->next`**，根本不会修改 `cur` 的任何字段。那么提前释放 `cur->lock` 后，其他线程会不会在 `prev->next = n` 之前把 `cur` 删掉导致 `n->next` 悬空？**不会！** 因为任何试图 `delete(cur)` 的线程都必须先获取 `cur` 的前驱（即 `prev`）的锁！只要当前线程仍握着 `prev->lock`，`cur` 就不可能被并发摘除。因此，在发现 `cur->value > value` 时即可立刻 `unlock(cur->lock)`，让下游线程提前通过 `cur` 继续并发推进，显著缩短临界区持锁时间。

2. **Slide 23 BST 细粒度锁的隐藏陷阱（双子节点删除）**：
   - **普通情况**（`insert` 以及删除 0 个或 1 个子节点的节点）：只需沿树根向叶子的单一路径手递手加锁，同时最多持有 2 把锁（`parent` 与 `cur`）。
   - **双子节点删除边界**：当待删除节点 `target` 同时拥有左右子树时，标准 BST 删除必须寻找 `target` 的**中序后继 `succ`**（右子树的最左节点），将 `succ->value` 覆写到 `target->value`，再摘除 `succ` 节点。
   - **正确持锁协议（最多 3 把锁）**：线程在定位 `target` 后，**必须持续握住 `target->lock`**（防止其他线程删除或修改 `target`），同时向 `target->right` 沿左分支手递手向下搜索，直至同时持有 `target->lock`、`succ_parent->lock` 与 `succ->lock`（当 `succ == target->right` 时为 2 把锁），完成值拷贝与 `succ` 摘除后再依次释放。
   - **无死锁偏序证明与死锁反例**：由于 `succ` 严格位于 `target` 的真子树中，节点深度满足严格偏序：
     $$\text{depth}(\text{target}) < \text{depth}(\text{succ\_parent}) < \text{depth}(\text{succ})$$
     等待图仍严格无环。**致命错误反例**：如果开发者试图为了“减少持锁时间”，先释放 `target->lock`，找到并锁住 `succ` 后再回头重新申请 `target->lock`，就会构造出子向父的反向加锁边——若此时另一线程正自顶向下从 `target` 往下找 `succ`，两核立刻**永久死锁**！

</div>
</details>

<details class="problem-details">
<summary>自测题 3：审计 Slide 28 无界 SPSC 队列的内存回收边界与弱序硬件内存屏障</summary>
<div class="details-body" markdown="1">

**题目**：
回顾 Slide 28 的无界 SPSC 链表队列代码：
```cpp
void push(Queue* q, int value) {
    Node* n = new Node{NULL, value};
    q->tail->next = n;      // (P1)
    q->tail = n;            // (P2)
    while (q->reclaim != q->head) {  // (P3)
        Node* tmp = q->reclaim;
        q->reclaim = q->reclaim->next;
        delete tmp;
    }
}
bool pop(Queue* q, int* value) {
    if (q->head != q->tail) {        // (C1)
        *value = q->head->next->value; // (C2)
        q->head = q->head->next;     // (C3)
        return true;
    }
    return false;
}
```
请回答以下三个工程问题：
1. 在弱序架构（如 ARMv8 / Apple Silicon）上，若不添加 `std::atomic` 内存序，`(P1)/(P2)` 与 `(C2)/(C3)` 各自可能发生哪两种致命乱序，导致数据损坏或 UAF？
2. 为什么 `(P3)` 中的 `while (q->reclaim != q->head)` 在 `pop()` 执行完毕时总能留住最新节点而不误删？这种设计存在什么潜在的**内存滞留**（Memory Footprint）边界缺点？
3. 如果将 `push()` 中的回收循环提前放到 `(P1)` 之前执行，是否依然线程安全？

---

**解析与推导**：

1. **弱序架构下的两种致命重排及修复**：
   - **生产者侧 `(P1)/(P2)` 重排**：处理器或编译器可能将 `q->tail = n`（`P2`）以及 `n->value = value` 之间的写顺序重排，使消费者在 `(C1)` 观测到 `q->head != q->tail` 后，在 `(C2)` 读到 `q->head->next == NULL`（空指针解引用崩溃！）或读到未初始化的 `n->value`。
     - **修复**：`(P2)` 对 `q->tail` 必须使用 **`memory_order_release`**，与消费者 `(C1)` 读取 `q->tail` 的 **`memory_order_acquire`** 建立 Happens-Before 同步边。
   - **消费者侧 `(C2)/(C3)` 重排**：处理器可能推测性地将 `q->head = q->head->next`（`C3`）提前对生产者可见，而真正加载 `q->head->next->value`（`C2`）尚未完成！一旦生产者立刻在 `(P3)` 观测到新的 `q->head` 并 `delete` 掉旧节点（或更糟：如果 `pop` 连续执行两步，导致正在读取的节点被提前回收），就会触发 UAF。
     - **修复**：`(C3)` 更新 `q->head` 必须使用 **`memory_order_release`**，与生产者 `(P3)` 读取 `q->head` 的 **`memory_order_acquire`** 配对。

2. **单哨兵滞留与“长期不 push”的内存驻留缺点**：
   - 因为 `head` 永远指向**已消费的最后一个哨兵节点**，循环终止条件 `reclaim != head` 保证 `reclaim` 最多推进到 `head` 本身就停下，绝不会越过 `head` 删除消费者下一步还要读取的 `head->next`。
   - **潜在缺点**：节点回收完全**挂载在 `push()` 路径上**。如果生产者突发压入 $10^6$ 个大对象后进入长时间静默（不再 `push`），即便消费者已经把 $10^6$ 个对象全部 `pop()` 完毕，这 $10^6$ 个节点（总计可能高达数 GB）仍会一直挂在 `reclaim` 到 `head` 之间**无法释放**，直到下一次 `push()` 到来或队列析构！

3. **将回收循环放到 `(P1)` 之前是否安全？**
   - **完全安全**！因为 `reclaim` 追赶的只取决于 `q->head`（且严格止步于 `head` 之前，永不触碰 `tail` 处的追加操作），与 `(P1)/(P2)` 在尾部挂接新节点完全独立。甚至把回收放在 `new Node` 之前，还可以直接**复用 `reclaim` 链上的旧节点**（当作单线程本地对象池），连 `new`/`delete` 系统调用都省掉，大幅提升延迟确定性！

</div>
</details>

<details class="problem-details">
<summary>自测题 4：审计 Slide 35 教学版 Hazard Pointer 的 UAF 漏洞，并写出 C++11 无漏洞修复协议</summary>
<div class="details-body" markdown="1">

**题目**：
观察 Slide 35 简化版 Hazard Pointer 的 `pop()` 关键代码：
```cpp
Stack old;
old.pop_count = s->pop_count;
old.top = s->top;
if (old.top == NULL) return NULL;
hazard = old.top;
Stack new_stack;
new_stack.top = old.top->next;   // <-- 安全吗？
```
1. 请构造精确的双线程执行交错，证明上述代码**在顺序一致性（SC）机器上依然会发生 Use-After-Free 崩溃**。
2. 假设你在 `hazard = old.top;` 之后补上了二次校验 `if (s->top != old.top) continue;`，为什么在 **x86-TSO**（公认的强内存序架构！）上依然可能发生 UAF？
3. 给出使用 C++11 `std::atomic` 修复后的完整 `pop_safe()` 协议，并证明为何该协议彻底杜绝 UAF。

---

**解析与推导**：

1. **SC 机器上的精确 UAF 崩溃交错**：
   设当前栈顶为 `A`，且线程 `T1` 的 `retireList` 已满（下一次 `retire` 立即触发扫描与物理 `delete`）：
```text
时刻 t1:  T0 读取 old.top = s->top (= A)，但在执行 `hazard = old.top` 之前被抢占！
          全局视角：HP[T0] 此时仍为 NULL。

时刻 t2:  T1 完整执行 pop()：
          - 设 HP[T1] = A，通过 DWCAS 将栈顶从 A 弹出改为 B；
          - 调用 retire(A) 扫描全局 HP 数组：观测到 HP[T0] == NULL；
          - T1 合法判定无任何线程持有 A 的引用，执行 `delete A`（物理释放内存）！

时刻 t3:  T0 苏醒，执行 `hazard = old.top`（把已释放的野地址 A 写进 HP[T0]——为时已晚！）
时刻 t4:  T0 执行 `new_stack.top = old.top->next`  ==>  解引用已释放野内存 A，触发 UAF / SIGSEGV！
```

2. **为什么加上二次校验后在 x86-TSO 上依然可能失败？**
   - [Lecture 20](../20_consistency/) 指出：x86-TSO 允许**Store-Load 重排**（核心写 `HP[T0] = A` 先进入本地私有 Store Buffer 尚未刷入共享缓存，随后的读 `verify = s->top` 提前越过 Store Buffer 执行完成！）。
   - 结果会出现如下致命对称错位：`T0` 的 `verify` 提前读到旧值 `s->top == A` 误判校验通过；与此同时 `T1` 执行 `DWCAS` 弹出 `A` 并扫描 `HP[T0]` 时，因 `T0` 的写还卡在 Store Buffer 里，`T1` 读到 `HP[T0] == NULL` 并物理 `delete A`！随后 `T0` 解引用 `A->next` 照样崩溃！
   - **唯一解药**：在“写 `HP[tid]`”与“重读 `s->top`”之间强制插入 **StoreLoad 全屏障**（在 C++11 中对应双方对 `HP` 和 `head` 使用 `std::memory_order_seq_cst`，或显式 `std::atomic_thread_fence(std::memory_order_seq_cst)`）。

3. **工业级修复协议与正确性证明**：
```cpp
struct alignas(16) TaggedPtr {
    Node* ptr;
    uint64_t count;
};

int pop_safe(Stack* s, int tid) {
    while (true) {
        TaggedPtr old_snap;
        // 阶段 A：宣告 + StoreLoad 全屏障 + 二次校验（确保 old_snap.ptr 被牢牢钉住）
        while (true) {
            old_snap = s->head.load(std::memory_order_acquire);
            if (old_snap.ptr == nullptr) {
                hp_table[tid].store(nullptr, std::memory_order_release);
                return EMPTY_SENTINEL;
            }
            // 1. 写入危险指针（seq_cst 触发 StoreLoad 屏障，强制刷出 Store Buffer）
            hp_table[tid].store(old_snap.ptr, std::memory_order_seq_cst);
            // 2. 二次校验：确认宣告全局可见之后，栈顶依然未变
            TaggedPtr verify = s->head.load(std::memory_order_seq_cst);
            if (verify.ptr == old_snap.ptr && verify.count == old_snap.count) {
                break;  // 保护生效！在清除 HP 前，任何线程绝不敢 delete old_snap.ptr
            }
        }

        // 阶段 B：安全解引用并用 128-bit DWCAS 提交弹出
        TaggedPtr desired{old_snap.ptr->next, old_snap.count + 1};
        if (s->head.compare_exchange_strong(old_snap, desired,
                                            std::memory_order_acq_rel,
                                            std::memory_order_acquire)) {
            int value = old_snap.ptr->value;
            // 3. 弹出后先清理自身 HP 槽位，再交由延迟回收器
            hp_table[tid].store(nullptr, std::memory_order_release);
            retire(old_snap.ptr);
            return value;
        }
    }
}
```
**正确性证明**：由 `memory_order_seq_cst` 全局单一修改序可知，若 `T0` 的二次校验 `verify == A` 成立，则必然有全局顺序：
$$\text{Write}(HP[T_0] = A) \prec_{\text{sc}} \text{Read}_{T_0}(\text{head} = A) \prec_{\text{sc}} \text{CAS}_{T_1}(\text{head}: A \to B) \prec_{\text{sc}} \text{Scan}_{T_1}(HP[T_0])$$
因此，`T1` 在扫描 `HP` 数组时**数学上必然观测到 `HP[T_0] == A`**，从而跳过 `delete A`，UAF 被严格归零。

</div>
</details>

<details class="problem-details">
<summary>自测题 5：Michael-Scott 队列 dequeue 跳过 tail 帮助的断链灾难，与 Harris 链表相邻双删交错追踪</summary>
<div class="details-body" markdown="1">

**题目**：
1. 在 Michael-Scott MPMC 队列的 `dequeue()` 中，当检测到 `head == tail` 且 `head->next != nullptr` 时，为什么**绝不能**省去 `CAS(&q->tail, tail, next)`、直接去 `CAS(&q->head, head, next)` 出队返回？请构造精确的断链交错。
2. 在 Harris 无锁链表 `A -> B -> C -> D` 中，线程 `T1` 执行 `delete(B)`，线程 `T2` 同时执行 `delete(C)`。请按时间步精确追踪两个线程在 **Harris 两阶段 LSB 标记删除** 下的交错，证明节点 `B` 和 `C` 最终都会从主链表中干净消失，绝不会出现“C 死灰复燃残留在主链表中”的错误。

---

**解析与推导**：

1. **Michael-Scott `dequeue()` 忽略滞后 `tail` 导致的断链灾难**：
   初始为空队列：`head == tail == D`，`D->next == NULL`。
```text
时刻 t1:  T1 执行 enqueue(42) 完成 Step 1: CAS(&D->next, NULL, N1(42)) 成功，
          但 T1 在执行 Step 2 更新 q->tail 前被抢占！
          当前状态:  head --> [D] ---> [N1(42) | next=NULL]
                     tail --> [D]

时刻 t2:  假设 T2 执行错误的 dequeue()：看到 D->next == N1 != NULL，
          不帮推进 tail，直接 CAS(&q->head, D, N1) 并 retire/delete(D)！
          灾难拓扑:  tail --> [D (已脱离队列甚至已被释放!)]
                     head --> [N1(42) | next=NULL]
          >>> 核心不变量“从 head 出发必须可达 tail”已被彻底撕毁！

时刻 t3:  T3 执行 enqueue(99)：顺着滞留在已释放节点 D 上的 tail 追加新节点，
          要么解引用野指针 D 崩溃，要么把 N2(99) 挂在孤岛 D 后面，
          从此之后所有新入队元素全部与 head 永久失联！
```
   **结论**：`dequeue()` 发现 `head == tail && next != NULL` 时必须先协助推进 `tail`，从数学上保证 `head` 永不越过 `tail`。

2. **Harris 链表并发相邻双删 `delete(B)` + `delete(C)` 精确交错**：
   初始状态：`[A | <B, 0>] -> [B | <C, 0>] -> [C | <D, 0>] -> [D | <NULL, 0>]`。
```text
时刻 t1:  T1 (delete B) 定位 A -> B -> C；
          T2 (delete C) 定位 B -> C -> D。

时刻 t2:  T1 执行阶段 1 逻辑删除 B: CAS(&B->next, <C, 0>, <C, 1>)  -->  成功!
          T2 执行阶段 1 逻辑删除 C: CAS(&C->next, <D, 0>, <D, 1>)  -->  成功!
          当前状态: [A | <B, 0>] -> [B | <C, 1>] -> [C | <D, 1>] -> [D | <NULL, 0>]
          (两个节点的逻辑删除均已在线性化点提交，且 B->next 与 C->next 均被永久冻结!)

时刻 t3:  T2 尝试执行阶段 2 物理摘除 C:
          CAS(&B->next, <C, 0>, <D, 0>)  -->  必然失败!
          (因为 B->next 实际为 <C, 1>，LSB 标记位拦截了 T2 在死节点 B 上的盲目改写!)

时刻 t4:  T1 执行阶段 2 物理摘除 B:
          CAS(&A->next, <B, 0>, <C, 0>)  -->  成功!
          当前链表: [A | <C, 0>] ---------> [C | <D, 1>] -> [D | <NULL, 0>]
          (注意：虽然 A 暂时指向了 C，但 C->next 的 LSB 依然带着逻辑删除标记 1!)

时刻 t5:  T2 因步骤 t3 失败而重新调用 search() 从表头扫描，
          沿着 A 找到带标记节点 [C | <D, 1>]，立刻执行物理摘除:
          CAS(&A->next, <C, 0>, <D, 0>)  -->  成功!
          最终链表: [A | <D, 0>] --------------------------> [D | <NULL, 0>]
```
   即便在时刻 t4 后 `T2` 崩溃挂起，任何后续调用 `contains(C)` 的线程读到 `is_marked(C->next) == true` 都会立刻返回 `false`（严格遵守线性化），且任意后续修改/搜索线程都会在遍历时顺手把 `C` 从 `A->next` 物理摘除。两个相邻删除完美收敛！

</div>
</details>

---

**课程前后衔接**：本讲展示了仅靠单字硬件原子指令（如 CAS）构建多节点无锁数据结构的惊人复杂性——为了守住并发正确性，程序员必须手工编排状态位打包、协作 Helping、内存屏障与延迟回收协议。能否让硬件直接把多条内存读写打包成一个“看起来像粗粒度锁、跑起来像细粒度无锁”的原子块？下一讲 [Lecture 18：事务内存（Transactional Memory）](../18_transactionalmem/) 将揭晓硬件/软件事务内存（HTM/STM）如何借助缓存一致性协议自动完成多地址冲突检测与投机回滚；而贯穿本讲所有无锁算法底层正确性的内存屏障规则，将在 [Lecture 20：硬件内存一致性模型](../20_consistency/) 中得到形式化闭环。
