本讲为卡内基梅隆大学并行计算机体系结构与编程课程（CMU 15-418/15-618, Fall 2026）第 16 讲，主题为**实现同步机制**（Implementing Synchronization）。课程从共享内存多处理器的底层视角出发，依次剖析同步原语的分类与三阶段模型、忙等待与阻塞同步的权衡、基于硬件原子指令的各类自旋锁（TS、TTS、指数退避锁、票据锁、数组锁与 MCS 队列锁）及其缓存一致性流量特征，并进一步探讨集中式屏障的竞态问题、感应反转优化与组合树屏障，最后引出面向低竞争场景的乐观并发思想。

---

## 一、课程导言与同步原语基础（Slides 01–07）

### Slide 01 · 课程标题：实现同步机制

![Slide 01：Lecture 16 Implementing Synchronization 封面页](/assets/slides/16_synchronization/slide-01.jpg)

**第 16 讲：实现同步机制（Lecture 16: Implementing Synchronization）**

- **课程名称**：并行计算机体系结构与编程（Parallel Computer Architecture and Programming）
- **课程编号与学期**：CMU 15-418/15-618，2026 年秋季学期（Fall 2026）
- **导语**：但请稍等，本讲内容远不止于此……（But wait, this lecture goes further than that…）

---

### Slide 02 · 一种早期的互斥解决方案（Dekker 算法）

![Slide 02：早期纯软件互斥算法 Dekker 算法伪代码](/assets/slides/16_synchronization/slide-02.jpg)

**一种早期的互斥解决方案（One Early Mutual Exclusion Solution）**

> 右上角标注：**此处仅作背景参考**（This is for context only）

在缺乏硬件原子指令的早期计算环境中，仅靠普通共享内存读写即可构造两个进程（`p0` 与 `p1`）之间的纯软件互斥协议。幻灯片展示了经典的 Dekker 算法伪代码，包含共享变量声明与两个并列进程的执行逻辑：

```text
variables
    wants_to_enter : array of 2 booleans
    turn : integer

    wants_to_enter[0] ← false
    wants_to_enter[1] ← false
    turn ← 0   // 或 1（or 1）
```

**进程 `p0` 逻辑（左栏）与进程 `p1` 逻辑（右栏）**：

```text
p0:
    wants_to_enter[0] ← true
    while wants_to_enter[1] {
        if turn ≠ 0 {
            wants_to_enter[0] ← false
            while turn ≠ 0 {
                // 忙等待（busy wait）
            }
            wants_to_enter[0] ← true
        }
    }

    // 临界区（critical section）
    ...
    turn ← 1
    wants_to_enter[0] ← false
    // 剩余区（remainder section）
```

```text
p1:
    wants_to_enter[1] ← true
    while wants_to_enter[0] {
        if turn ≠ 1 {
            wants_to_enter[1] ← false
            while turn ≠ 1 {
                // 忙等待（busy wait）
            }
            wants_to_enter[1] ← true
        }
    }

    // 临界区（critical section）
    ...
    turn ← 0
    wants_to_enter[1] ← false
    // 剩余区（remainder section）
```

- **算法要旨**：`wants_to_enter[i]` 声明进程 $i$ 希望进入临界区，而共享整型变量 `turn` 用于在双方同时请求时仲裁先后权——不占轮次的一方主动撤回请求并忙等待，直到对方退出临界区并移交 `turn`。
- **脚注出处**：代码摘自 [Wikipedia: Dekker's algorithm](https://en.wikipedia.org/wiki/Dekker%27s_algorithm)。

---

### Slide 03 · 今日主题：高效实现同步原语

![Slide 03：高效实现同步原语的两大分类](/assets/slides/16_synchronization/slide-03.jpg)

**今日主题：高效实现同步原语（Today's topic: efficiently implementing synchronization primitives）**

- **用于确保互斥的原语**（Primitives for ensuring mutual exclusion）
  - **锁**（Locks）
  - **原子原语**（Atomic primitives），例如 `atomic_add`
  - **事务**（Transactions，将在课程后续内容中讲授）
- **用于事件通知的原语**（Primitives for event signaling）
  - **屏障**（Barriers）
  - **标志位**（Flags）

---

### Slide 04 · 同步事件的三个阶段

![Slide 04：同步事件的三个阶段模型](/assets/slides/16_synchronization/slide-04.jpg)

**同步事件的三个阶段（Three phases of a synchronization event）**

1. **获取方法**（Acquire method）
   - 线程如何尝试获得对受保护资源的访问权（How a thread attempts to gain access to protected resource）。
2. **等待算法**（Waiting algorithm）
   - 当共享资源尚未就绪时，线程如何等待访问授权（How a thread waits for access to be granted to shared resource）。
3. **释放方法**（Release method）
   - 当线程在同步区域内的工作完成后，如何使其他线程能够获得该资源（How thread enables other threads to gain resource when its work in the synchronized region is complete）。

---

### Slide 05 · 忙等待（自旋）

![Slide 05：忙等待（自旋）的概念与课堂思考问题](/assets/slides/16_synchronization/slide-05.jpg)

**忙等待（Busy waiting）**

- **忙等待**（Busy waiting，又称“自旋”，a.k.a. "spinning"）：

```c
while (condition X not true) {}
logic that assumes X is true
```

（当条件 `X` 不成立时持续空循环轮询；一旦跳出循环，随即执行以 `X` 为真为前提的后续逻辑。）

- **在 15-213 或操作系统等课程中，你肯定也讨论过同步问题**（In classes like 15-213 or in operating systems, you have certainly also talked about synchronization）：
  - **你可能曾被教导说忙等待是不好的：为什么？**（You might have been taught busy-waiting is bad: why?）
  - *要点提示*：在分时复用或单核/过度订阅的通用操作系统环境中，自旋线程持续占用 CPU 周期与功耗却不做任何有效推进，甚至可能挤占本应运行并释放锁的线程的时间片，导致严重的性能退化乃至活锁/优先级反转。

---

### Slide 06 · 阻塞同步

![Slide 06：阻塞同步的思想与 pthread_mutex 示例](/assets/slides/16_synchronization/slide-06.jpg)

**“阻塞”同步（"Blocking" synchronization）**

- **核心思想**（Idea）：如果由于无法获取某项资源而导致当前线程无法继续推进，那么理想做法是将执行资源让渡给另一个线程（抢占当前正在运行的线程）。

```c
if (condition X not true)
    block until true;  // 操作系统调度器取消对该线程的调度（OS scheduler de-schedules thread）
                       // （让另一个线程使用处理器，lets another thread use the processor）
```

- **pthreads 互斥锁示例**（pthreads mutex example）：

```c
pthread_mutex_t mutex;
pthread_mutex_lock(&mutex);
```

---

### Slide 07 · 忙等待与阻塞的权衡

![Slide 07：忙等待优于阻塞的条件与自旋锁 API 示例](/assets/slides/16_synchronization/slide-07.jpg)

**忙等待 vs. 阻塞（Busy waiting vs. blocking）**

- **在满足以下条件时，忙等待可能优于阻塞同步**（Busy-waiting can be preferable to blocking if）：
  - **调度开销大于预期等待时间**（Scheduling overhead is larger than expected wait time）。
  - **处理器资源不需要分配给其他任务**（Processor's resources not needed for other tasks）：
    - 在并行程序中这通常是成立的，因为运行性能关键的并行应用时，我们通常**不会过度订阅系统**（oversubscribe a system），例如不会在同一时间运行多个彼此独立的 CPU 密集型程序。
    - **重要澄清**（Clarification）：切勿将上述论断与**多线程的价值**（value of multi-threading）相混淆——在**同一个应用程序内部**交错执行多个线程或任务，以利用其他计算工作来隐藏长延迟访存操作（hiding long latency of memory operations），依然是非常有价值的。
- **接口示例**（Examples）：

```c
pthread_spinlock_t spin;
pthread_spin_lock(&spin);
```

```c
int lock;
OSSpinLockLock(&lock);  // OSX 自旋锁（OSX spin lock）
```

---

## 二、锁的实现基础与 Test-and-Set 锁分析（Slides 08–14）

### Slide 08 · 章节过渡：实现锁

![Slide 08：章节标题页 Implementing Locks](/assets/slides/16_synchronization/slide-08.jpg)

**实现锁（Implementing Locks）**

本节转入互斥锁的底层硬件与软件实现：首先分析纯加载/存储指令构造锁为何失效，随后引入硬件原子指令，并在监听式缓存一致性协议框架下定量评估自旋锁的通信流量与扩展性。

---

### Slide 09 · 热身：一个简单但错误的锁

![Slide 09：基于普通加载与存储指令的错误锁实现及数据竞争示例](/assets/slides/16_synchronization/slide-09.jpg)

**热身：一个简单但错误的锁（Warm up: a simple, but incorrect, lock）**

```asm
lock:    ld   R0, mem[addr]    // 将内存字加载到寄存器 R0（load word into R0）
         cmp  R0, #0           // 将 R0 与 0 比较（compare R0 to 0）
         bnz  lock             // 若非零则跳回顶部继续循环（if nonzero jump to top）
         st   mem[addr], #1

unlock:  st   mem[addr], #0    // 将 0 存回该地址（store 0 to address）
```

- **问题所在**：存在**数据竞争**（data race），因为**加载-测试-存储**（LOAD-TEST-STORE）序列并非原子操作！
- **竞态交错示例**：
  1. 处理器 0 加载地址 `X`，观测到值为 `0`（Processor 0 loads address X, observes 0）；
  2. 处理器 1 加载地址 `X`，同样观测到值为 `0`（Processor 1 loads address X, observes 0）；
  3. 处理器 0 向地址 `X` 写入 `1`（Processor 0 writes 1 to address X）；
  4. 处理器 1 向地址 `X` 写入 `1`（Processor 1 writes 1 to address X）——两个处理器同时以为自己获得了锁，互斥性遭到破坏。

---

### Slide 10 · 基于 Test-and-Set 的锁

![Slide 10：原子 test-and-set 指令语义与基于该指令的自旋锁汇编实现](/assets/slides/16_synchronization/slide-10.jpg)

**基于 Test-and-Set 的锁（Test-and-set based lock）**

- **原子 test-and-set 指令**（Atomic test-and-set instruction）：

```asm
ts R0, mem[addr]    // 将 mem[addr] 加载到 R0（load mem[addr] into R0）
                    // 若 mem[addr] 为 0，则将 mem[addr] 置为 1（if mem[addr] is 0, set mem[addr] to 1）
```

- **加锁与解锁汇编实现**：

```asm
lock:    ts   R0, mem[addr]    // 将该内存字原值加载到 R0 并原子置 1（load word into R0）
         bnz  R0, lock         // 若原值为 0，则成功获得锁；否则跳回重试（if 0, lock obtained）

unlock:  st   mem[addr], #0    // 向该地址写入 0 释放锁（store 0 to address）
```

---

### Slide 11 · Test-and-Set 锁的缓存一致性流量分析

![Slide 11：三核系统 P0、P1、P2 执行 Test-and-Set 锁的缓存一致性流量时序图](/assets/slides/16_synchronization/slide-11.jpg)

**Test-and-Set 锁：考察缓存一致性流量（Test-and-set lock: consider coherence traffic）**

幻灯片通过三列时间轴（从上到下表示时间推进），展示了三个处理器（**Processor 0**、**Processor 1**、**Processor 2**）在共享总线监听缓存一致性协议下竞争同一把 Test-and-Set 锁时的总线事务与缓存失效过程。图中虚线框标注为 `T&S`（原子 `test-and-set` 操作），橙色色块图例表示**线程持有锁**（`= thread has lock`）：

| 时序阶段 | Processor 0 | Processor 1 | Processor 2 |
| :--- | :--- | :--- | :--- |
| **1. P0 首次加锁（`T&S`）** | 发出 `BusRdX`，在缓存中更新该行（置为 `1`）——**开始进入橙色持锁区间** | 收到 `Invalidate line`（缓存行失效） | 收到 `Invalidate line`（缓存行失效） |
| **2. P1 尝试加锁（`T&S`）** | 收到 `Invalidate line`（仍在持锁区间内，纵向箭头标注 `[P0 is holding lock...]`） | 发出 `BusRdX`，尝试更新（`t&s` 失败） | — |
| **3. P2 尝试加锁（`T&S`）** | （持续持有锁） | 收到 `Invalidate line` | 发出 `BusRdX`，尝试更新（`t&s` 失败） |
| **4. P1 再次尝试（`T&S`）** | （持续持有锁） | 发出 `BusRdX`，尝试更新（`t&s` 失败） | 收到 `Invalidate line` |
| **5. P2 再次尝试（`T&S`）** | （持续持有锁） | 收到 `Invalidate line` | 发出 `BusRdX`，尝试更新（`t&s` 失败） |
| **6. P0 释放锁（`unlock`）** | 发出 `BusRdX`，在缓存中更新该行（置为 `0`）——**结束橙色持锁区间** | — | 收到 `Invalidate line` |
| **7. P1 成功抢锁（`T&S`）** | 收到 `Invalidate line` | 发出 `BusRdX`，在缓存中更新该行（置为 `1`）——**P1 进入橙色持锁区间** | — |

- **图解要点**：由于每次 `T&S` 均属于带写意图的原子读-改-写操作，即便测试失败（锁仍为 `1`），等待者也会不断在总线上广播 `BusRdX` 独占请求，导致全系统反复触发缓存行失效与总线拥塞；连持有锁的 P0 在释放锁时也不得不再次发起 `BusRdX` 抢占总线。

---

### Slide 12 · 理解自测

![Slide 12：关于 Slide 11 时序图的两个理解自测问题](/assets/slides/16_synchronization/slide-12.jpg)

**理解自测（Check your understanding）**

- **问题 1**：在上一张幻灯片中，运行在 P0 上的线程持有锁的时间跨度是多长？（On the previous slide, what is the duration of time the thread running on P0 holds the lock?）
  - *参考解析*：即 Slide 11 中 P0 一列被橙色高亮覆盖的完整区间——从 P0 首次 `T&S` 将缓存行更新为 `1` 开始，一直持续到 P0 执行 `unlock` 再次发起 `BusRdX` 并将缓存行更新为 `0` 为止。
- **问题 2**：在哪些时间点上，P0 的缓存中包含着存有该锁变量的缓存行的有效副本？（At what points in time does P0's cache contain a valid copy of the cache line containing the lock variable?）
  - *参考解析*：仅存在于**两个极短暂的窗口**——（1）P0 刚执行完 `T&S` 将该行置 `1` 之后，直到紧接着 P1 发起下一次 `T&S`（`BusRdX`）使 P0 的缓存行失效之前；（2）P0 释放锁重新通过 `BusRdX` 拿到该行并将其置 `0` 之后，直到 P1 立刻发起 `BusRdX` 抢锁再次使 P0 该行失效之前。在持有锁的绝大部分时间里，P0 本地缓存中的该锁行实际上处于**无效**（Invalid）状态。

---

### Slide 13 · Test-and-Set 锁的性能表现

![Slide 13：Test-and-Set 锁在 1 至 16 个处理器上的实测耗时折线图](/assets/slides/16_synchronization/slide-13.jpg)

**Test-and-Set 锁的性能表现（Test-and-set lock performance）**

- **基准测试设置**：
  - 由 $P$ 个处理器合计执行总数为 $N$ 次的加锁/解锁序列（Benchmark: execute a total of $N$ lock/unlock sequences (in aggregate) by $P$ processors）。
  - 图中已剔除临界区执行时间，因此折线仅绘制获取与释放锁所耗费的时间（Critical section time removed so graph plots only time acquiring/releasing the lock）。
- **左上角基准测试代码框**：

```c
// Benchmark executes:
lock(L);
critical-section(c)
unlock(L);
```

- **折线图坐标与数据趋势解读**：
  - **横轴**：处理器数量（Number of processors，范围 1 至 16，主刻度标注 `3, 5, 7, 9, 11, 13, 15`）。
  - **纵轴**：时间（Time，单位为微秒 $\mu\text{s}$，范围 `0` 至 `20`）。
  - **实测曲线特征**：在 1 核时总锁开销极低（约 $0.3\ \mu\text{s}$），2 核约 $1.4\ \mu\text{s}$，3 核约 $3.2\ \mu\text{s}$；从 4 核开始总线竞争急剧恶化，耗时陡增至约 $10.5\ \mu\text{s}$、5 核达约 $12.6\ \mu\text{s}$；虽在 7 核（约 $9.1\ \mu\text{s}$）和 10 核（约 $11.3\ \mu\text{s}$）处出现局部波动回落，但整体呈显著恶化趋势，11 核飙升至约 $16.5\ \mu\text{s}$，15 核达约 $18.1\ \mu\text{s}$，16 核进一步突破 $18.5\ \mu\text{s}$。
- **右侧分析标注框**：
  - **总线争用增加了传递锁所需的时间**——锁持有者必须等待抢占总线才能完成释放操作（Bus contention increases amount of time to transfer lock (lock holder must wait to acquire bus to release)）。
  - **图中未展示的隐性代价**：总线争用同样会拖慢临界区自身代码的执行速度（Not shown: bus contention also slows down execution of critical section）。
- **脚注图源**：Figure credit: Culler, Singh, and Gupta。

---

### Slide 14 · 理想锁的性能特征

![Slide 14：理想锁的五大性能特征及简单 Test-and-Set 锁的评估总结](/assets/slides/16_synchronization/slide-14.jpg)

**理想锁的性能特征（Desirable lock performance characteristics）**

- **低延迟**（Low latency）
  - 如果锁当前空闲且没有其他处理器在尝试获取它，处理器应当能够迅速获得该锁（If lock is free and no other processors are trying to acquire it, a processor should be able to acquire the lock quickly）。
- **低互连流量**（Low interconnect traffic）
  - 如果所有处理器同时尝试获取锁，它们应当以尽可能少的互连通信流量依次获得该锁（If all processors are trying to acquire lock at once, they should acquire the lock in succession with as little traffic as possible）。
- **可扩展性**（Scalability）
  - 延迟与互连流量应当随处理器数量的增加呈合理比例缩放（Latency / traffic should scale reasonably with number of processors）。
- **低存储开销**（Low storage cost）
- **公平性**（Fairness）
  - 避免线程饥饿或显著的不公平（Avoid starvation or substantial unfairness）。
  - 一种理想准则：处理器应当按照它们请求访问锁的先后顺序依次获得锁（One ideal: processors should acquire lock in the order they request access to it）。

> **底部红色总结**：**简单 test-and-set 锁**在低竞争下延迟低，但互连流量高、扩展性差；存储开销低（仅需一个 `int`），且没有任何公平性保障（Simple test-and-set lock: low latency (under low contention), high traffic, poor scaling, low storage cost (one int), no provisions for fairness）。

---

## 三、可扩展自旋锁的演进（Slides 15–22）

### Slide 15 · Test-and-Test-and-Set（TTS）锁

![Slide 15：Test-and-Test-and-Set 锁的 C 语言实现代码](/assets/slides/16_synchronization/slide-15.jpg)

**Test-and-Test-and-Set 锁（Test-and-test-and-set lock）**

```c
void Lock(int* lock) {
    while (1) {
        while (*lock != 0);              // 当其他处理器持有锁时持续本地只读轮询
                                         // (while another processor has the lock...)

        if (test_and_set(*lock) == 0)    // 当观测到锁被释放时，再尝试原子获取
            return;                      // (when lock is released, try to acquire it)
    }
}

void Unlock(volatile int* lock) {
    *lock = 0;
}
```

- **设计要点**：内层 `while (*lock != 0);` 仅执行普通读操作（在缓存命中后不再产生总线事务）；只有当持有者释放锁将 `*lock` 置为 `0` 后，等待者才跳出内层循环，执行原子 `test_and_set(*lock)` 竞争锁的所有权。

---

### Slide 16 · Test-and-Test-and-Set 锁的缓存一致性流量

![Slide 16：三核系统 P1、P2、P3 执行 Test-and-Test-and-Set 锁的缓存一致性流量时序图](/assets/slides/16_synchronization/slide-16.jpg)

**Test-and-Test-and-Set 锁：缓存一致性流量（Test-and-test-and-set lock: coherence traffic）**

幻灯片以 **Processor 1**、**Processor 2**、**Processor 3** 三核为例，按时间自上而下描绘了 TTS 锁的总线与缓存事件（虚线框表示 `T&S`，橙色区域表示 `= thread has lock`）：

| 时序阶段 | Processor 1 | Processor 2 | Processor 3 |
| :--- | :--- | :--- | :--- |
| **1. P1 加锁（`T&S`）** | 发出 `BusRdX`，在缓存中更新该行（置为 `1`）——**P1 进入橙色持锁区间** | 收到 `Invalidate line` | 收到 `Invalidate line` |
| **2. P2、P3 首次只读测试** | （持续持锁：`[P1 is holding lock...]`） | 发出一次 `BusRd` 将锁行载入共享态 | 发出一次 `BusRd` 将锁行载入共享态 |
| **3. P1 持锁期间的本地自旋** | （持续持锁，总线安静） | `[Many reads from local cache]`（大量命中本地缓存的读操作，**零总线流量**） | `[Many reads from local cache]`（大量命中本地缓存的读操作，**零总线流量**） |
| **4. P1 释放锁** | 发出 `BusRdX`，在缓存中更新该行（置为 `0`）——**P1 退出持锁区间** | 收到 `Invalidate line` | 收到 `Invalidate line` |
| **5. P2、P3 读缺失重载** | — | 发出 `BusRd`（读到 `0`） | 发出 `BusRd`（读到 `0`） |
| **6. P2 率先执行 `T&S`** | 收到 `Invalidate line` | 发出 `BusRdX`，更新缓存行（置为 `1`）——**P2 进入橙色持锁区间** | — |
| **7. P3 紧随执行 `T&S`** | — | 收到 `Invalidate line`（但 P2 仍持有锁） | 发出 `BusRdX`，尝试更新（`t&s` 失败） |

- **图解要点**：与 Slide 11 的 TS 锁相比，TTS 锁彻底消除了持锁期间的持续总线风暴；但每当锁被释放时，所有等待者仍会同时感知缓存失效、同时发出 `BusRd`，并紧接着同时发起一轮 `BusRdX` 抢锁，形成“释放瞬间的惊群效应”。

---

### Slide 17 · Test-and-Test-and-Set 锁的特性

![Slide 17：Test-and-Test-and-Set 锁的延迟、流量、扩展性、存储与公平性特征总结](/assets/slides/16_synchronization/slide-17.jpg)

**Test-and-Test-and-Set 锁的特性（Test-and-test-and-set characteristics）**

- **在无竞争（uncontended）情况下，延迟略高于 test-and-set 锁**（Slightly higher latency than test-and-set in uncontended case）
  - 必须先执行一次普通测试（test），再执行一次 test-and-set（Must test… then test-and-set）。
- **产生的互连流量大幅减少**（Generates much less interconnect traffic）
  - 每次锁释放时，对每个等待处理器产生一次失效，即 $O(P)$ 次失效（One invalidation, per waiting processor, per lock release ($O(P)$ invalidations)）。
  - 如果所有处理器都将该锁缓存在本地，每次释放引发的整体抢锁交互将产生 $O(P^2)$ 的互连流量（This is $O(P^2)$ interconnect traffic if all processors have the lock cached）。
  - 回顾：简单 test-and-set 锁在**每次测试**（per test）时都会对每个等待处理器产生一次失效（Recall: test-and-set lock generated one invalidation per waiting processor per test）。
- **可扩展性更好**（More scalable，得益于更低的通信流量，due to less traffic）。
- **存储开销不变**（Storage cost unchanged），仍为一个 `int`（one int）。
- **仍然没有任何公平性保障**（Still no provisions for fairness）。

---

### Slide 18 · 带退避机制的 Test-and-Set 锁

![Slide 18：带指数退避的 Test-and-Set 锁代码及其性能与公平性特征](/assets/slides/16_synchronization/slide-18.jpg)

**带退避机制的 Test-and-Set 锁（Test-and-set lock with back off）**

**基本策略**：获取锁失败后，延迟等待一段时间再进行重试（Upon failure to acquire lock, delay for awhile before retrying）。

```c
void Lock(volatile int* l) {
    int amount = 1;
    while (1) {
        if (test_and_set(*l) == 0)
            return;
        delay(amount);
        amount *= 2;
    }
}
```

（注：原幻灯片将 `int amount = 1;`、`delay(amount);` 与 `amount *= 2;` 标为红色，以突出指数退避的新增逻辑。）

- **与 test-and-set 锁具有相同的无竞争（uncontended）延迟，但在存在竞争时延迟可能更高。为什么？**（Same uncontended latency as test-and-set, but potentially higher latency under contention. Why?）
  - *原理解析*：当锁已被前任持有者释放时，所有等待线程可能恰好都正处于较长的 `delay(amount)` 退避休眠期内，无法立即察觉锁已空闲，从而导致锁在无人使用的情况下白白空置。
- **产生的流量低于朴素 test-and-set 锁**（Generates less traffic than test-and-set），因为等待者不再持续不断地尝试获取锁（not continually attempting to acquire lock）。
- **改善了可扩展性**（Improves scalability，源于流量降低，due to less traffic）。
- **存储开销不变**（Storage cost unchanged），锁本身仍仅需一个 `int`（still one int for lock）。
- **指数退避会导致严重的不公平性**（Exponential back-off can cause severe unfairness）：
  - 新到达的请求者退避间隔更短（Newer requesters back off for shorter intervals），因此重试更频繁，容易持续抢在早已排队的旧请求者之前获得锁，引发饥饿。

---

### Slide 19 · 票据锁（Ticket Lock）

![Slide 19：票据锁原理、叫号牌类比图与 C 语言代码实现](/assets/slides/16_synchronization/slide-19.jpg)

**票据锁（Ticket lock）**

**Test-and-set 风格锁的主要问题**：每当锁被释放时，所有等待处理器都会同时使用 `test-and-set` 争抢该锁（Main problem with test-and-set style locks: upon release, all waiting processors attempt to acquire lock using test-and-set）。

> 右上角配有电子叫号牌插图，红点阵 LED 显示 **NOW SERVING 52**（当前服务号：52），形象类比银行/柜台“先取号、按号叫人”的有序排队机制。

```c
struct lock {
    volatile int next_ticket;
    volatile int now_serving;
};

void Lock(lock* l) {
    int my_ticket = atomic_increment(&l->next_ticket);  // 领取一张“票号”（take a "ticket"）
    while (my_ticket != l->now_serving);                // 等待叫到自己的号码
}                                                       // (wait for number to be called)

void unlock(lock* l) {
    l->now_serving++;
}
```

- **获得锁的瞬间无需执行原子操作，只需一次普通读操作**（No atomic operation needed to acquire the lock (only a read)）。
- **结果**：每次锁释放仅产生一次失效写入，对应 $O(P)$ 的互连流量（Result: only one invalidation per lock release ($O(P)$ interconnect traffic)）——即由于所有 $P-1$ 个等待处理器都在轮询同一个 `now_serving` 变量，该次写入会失效所有等待者的副本并触发 $O(P)$ 次读缺失；同时天然实现了严格的 FIFO 公平性。

---

### Slide 20 · 数组锁（Array-Based Lock）

![Slide 20：数组锁的代码实现与流量、空间、原子操作复杂度权衡](/assets/slides/16_synchronization/slide-20.jpg)

**数组锁（Array-based lock）**

- **每个处理器在彼此不同的内存地址上自旋**（Each processor spins on a different memory address）。
- **在尝试获取锁时利用原子操作为自己分配专属地址**（Utilizes atomic operation to assign address on attempt to acquire）。

```c
struct lock {
    volatile padded_int status[P];  // 通过填充使各元素不落在同一缓存行中
                                    // (padded to keep off same cache line)
    volatile int head;
};

int my_element;

void Lock(lock* l) {
    my_element = atomic_circ_increment(&l->head);   // 假设为循环自增（assume circular increment）
    while (l->status[my_element] == 1);
}

void unlock(lock* l) {
    l->status[my_element] = 1;
    l->status[circ_next(my_element)] = 0;           // next() 返回下一个槽位索引（next() gives next index）
}
```

- **每次锁释放仅产生 $O(1)$ 的互连流量，但每把锁需要与处理器数 $P$ 成线性比例的空间**（$O(1)$ interconnect traffic per release, but lock requires space linear in $P$）。
- **此外，原子循环自增是更为复杂的操作，带来更高的硬件/实现开销**（Also, the atomic circular increment is a more complex operation (higher overhead)）。

---

### Slide 21 · x86 原子比较并交换指令（cmpxchg）

![Slide 21：x86 lock cmpxchg 指令语义标注与课堂自测题](/assets/slides/16_synchronization/slide-21.jpg)

**x86 `cmpxchg` 指令（x86 cmpxchg）**

- **比较并交换**（Compare and exchange）：配合 `lock` 前缀使用时具备原子性（atomic when used with `lock` prefix）。

```asm
lock cmpxchg dst, src
```

**指令各部分的图解标注**：
- `lock`：`lock` 前缀，使整个操作原子化（`lock prefix (makes operation atomic)`）。
- `dst`（图中箭头指向目标操作数附近）：通常是一个内存地址（`often a memory address`）。

**指令执行语义及寄存器标注**：

```c
if (dst == EAX)
    ZF = 1
    dst = src
else
    ZF = 0
    EAX = dst
```

- `EAX`：x86 累加器寄存器（`x86 accumulator register`）。
- `ZF`：标志寄存器中的零标志位（`flag register`）。

> **右下角灰色自测框**（Self-check）：你能否用 `cmpxchg` 编写实现原子 `test-and-set` 的汇编代码？（Can you implement ASM for atomic test-and-set using `cmpxchg`?）
> - *参考思路*：先将期望旧值 `0` 装入 `EAX`（`mov eax, 0`），将欲写入的新值 `1` 装入另一寄存器如 `ECX`（`mov ecx, 1`），再执行 `lock cmpxchg [addr], ecx`。若原内存值为 `0`，则被原子置为 `1` 且 `EAX` 保持 `0`（`ZF=1`）；若原内存值已为 `1`，则内存不变且 `EAX` 被更新为 `1`（`ZF=0`），调用方直接检查 `EAX` 或 `ZF` 即可得知是否成功获锁。

---

### Slide 22 · 基于队列的锁（MCS 锁）

![Slide 22：MCS 队列锁的设计理念与 AcquireQLock / ReleaseQLock 伪代码](/assets/slides/16_synchronization/slide-22.jpg)

**基于队列的锁（MCS 锁，Queue-based Lock (MCS lock)）**

- **构建一个等待者队列**（Create a queue of waiters）
  - 每个线程各自在本地分配一块存储空间用于自旋等待（Each thread allocates a local space on which to wait）。
- **伪代码说明**（Pseudo-code）：
  - `glock`：全局锁指针（global lock）
  - `mlock`：当前线程私有锁节点，包含状态位 `state` 与后继指针 `next`（my lock (state, next pointer)）

**加锁伪代码（左栏）**：

```c
AcquireQLock(*glock, *mlock)
{
    mlock->next = NULL;
    mlock->state = UNLOCKED;
    ATOMIC();
        prev = glock
        *glock = mlock
    END_ATOMIC();
    if (prev == NULL) return;
    mlock->state = LOCKED;
    prev->next = mlock;
    while (mlock->state == LOCKED)
        ; // 自旋等待（SPIN）
}
```

**解锁伪代码（右栏）**：

```c
ReleaseQLock(*glock, *mlock)
{
    do {
        if (mlock->next == NULL) {
            x = CMPXCHG(glock, mlock, NULL);
            if (x == mlock) return;
        }
        else
        {
            mlock->next->state = UNLOCKED;
            return;
        }
    } while (1);
}
```

- **机制说明**：`ATOMIC()` 区块在硬件上对应一次原子交换（`prev = atomic_swap(glock, mlock)`），将当前线程节点原子挂载至队尾并取回前驱指针。若队列原本为空（`prev == NULL`），直接获锁返回；否则将自身状态置为 `LOCKED`、链接到前驱的 `next` 指针并在自己的本地 `mlock->state` 上自旋。释放锁时，若 `mlock->next` 为 `NULL`，则通过 `CMPXCHG(glock, mlock, NULL)` 尝试将队尾复位为空；若 `CMPXCHG` 失败，说明已有新后继抢先更新了 `*glock` 但尚未写入 `prev->next`，故循环等待直至 `mlock->next` 非空后再将后继节点置为 `UNLOCKED`。如此同时实现了每次释放 $O(1)$ 互连流量、严格 FIFO 公平性与每锁 $O(1)$ 静态空间。

---

## 四、屏障（Barrier）的高效实现（Slides 23–28）

### Slide 23 · 章节过渡：实现屏障

![Slide 23：章节标题页 Implementing Barriers](/assets/slides/16_synchronization/slide-23.jpg)

**实现屏障（Implementing Barriers）**

在完成互斥锁的剖析之后，本节转向另一类核心同步原语——用于全局事件同步的**屏障**（Barrier），重点分析集中式屏障的重用竞态陷阱、感应反转优化以及面向大规模互连网络的组合树设计。

---

### Slide 24 · 实现集中式屏障（基于共享计数器）

![Slide 24：基于共享计数器的朴素集中式屏障实现及连续调用思考题](/assets/slides/16_synchronization/slide-24.jpg)

**实现集中式屏障（基于共享计数器）（Implementing a centralized barrier (Based on shared counter)）**

```c
struct Barrier_t {
    LOCK lock;
    int counter;   // 初始化为 0（initialize to 0）
    int flag;      // flag 字段很可能需要填充使其独占一条缓存行。为什么？
                   // (the flag field should probably be padded to
                   //  sit on its own cache line. Why?)
};

// 面向 p 个处理器的屏障（barrier for p processors）
void Barrier(Barrier_t* b, int p) {
    lock(b->lock);
    if (b->counter == 0) {
        b->flag = 0;             // 第一个到达屏障的线程将 flag 清零
                                 // (first thread arriving at barrier clears flag)
    }
    int num_arrived = ++(b->counter);
    unlock(b->lock);

    if (num_arrived == p) {      // 最后一个到达者置位 flag（last arriver sets flag）
        b->counter = 0;
        b->flag = 1;
    }
    else {
        while (b->flag == 0);    // 等待 flag（wait for flag）
    }
}
```

> **右侧问题框**：**这段代码能正常工作吗？请考虑以下场景**（Does it work? Consider:）：
> ```c
> do stuff ...
> Barrier(b, P);
> do more stuff ...
> Barrier(b, P);
> ```

- **嵌入思考题解析**：
  1. **为何 `flag` 应填充至独立缓存行？** 因为所有先到线程都在自旋读取 `b->flag`；若它与 `lock` 或 `counter` 同处一条缓存行，后续到达线程对 `lock`/`counter` 的写操作会因伪共享（False Sharing）不断失效等待者的 `flag` 缓存行，制造大量冗余总线流量。
  2. **该实现是否正确？** **不正确（会死锁）**！当最后一个线程在第一次屏障将 `b->counter = 0` 且 `b->flag = 1` 后，某个跑得快的线程可能立即离开第一次屏障、迅速完成 `do more stuff ...` 并率先进入第二次屏障；它发现 `b->counter == 0`，于是将 `b->flag` 重新清零为 `0`。此时若仍有慢线程尚未在第一次屏障中读到 `flag == 1`，慢线程将永久困在第一次屏障，快线程则永久困在第二次屏障。

---

### Slide 25 · 正确的集中式屏障

![Slide 25：引入到达计数器与离开计数器的正确集中式屏障实现](/assets/slides/16_synchronization/slide-25.jpg)

**正确的集中式屏障（Correct centralized barrier）**

```c
struct Barrier_t {
    LOCK lock;
    int arrive_counter;   // 初始化为 0：已到达屏障的线程数
                          // (initialize to 0 (number of threads that have arrived))
    int leave_counter;    // 初始化为 P：已离开屏障的线程数
                          // (initialize to P (number of threads that have left barrier))
    int flag;
};

// 面向 p 个处理器的屏障（barrier for p processors）
void Barrier(Barrier_t* b, int p) {
    lock(b->lock);
    if (b->arrive_counter == 0) {     // 如果是第一个到达的线程……（if first to arrive...）
        if (b->leave_counter == P) {  // 检查以确保没有其他线程“仍停留在屏障中”
                                      // (check to make sure no other threads "still in barrier")
            b->flag = 0;              // 第一个到达的线程清零 flag（first arriving thread clears flag）
        } else {
            unlock(lock);
            while (b->leave_counter != P);  // 等待所有线程离开后再清零
                                            // (wait for all threads to leave before clearing)
            lock(lock);
            b->flag = 0;              // 第一个到达的线程清零 flag（first arriving thread clears flag）
        }
    }
    int num_arrived = ++(b->arrive_counter);
    unlock(b->lock);

    if (num_arrived == p) {           // 最后一个到达者置位 flag（last arriver sets flag）
        b->arrive_counter = 0;
        b->leave_counter = 1;
        b->flag = 1;
    }
    else {
        while (b->flag == 0);         // 等待 flag（wait for flag）
        lock(b->lock);
        b->leave_counter++;
        unlock(b->lock);
    }
}
```

> **右侧核心思想框**：**核心思路**：在为进入第二次屏障而清零 `flag` 之前，先等待所有进程离开第一次屏障（Main idea: wait for all processes to leave first barrier, before clearing flag for entry into the second）。

（注：原幻灯片将两处自旋语句 `while (b->leave_counter != P);` 与 `while (b->flag == 0);` 标为红色，用以引出下一页“减少为单次自旋”的优化对比。）

---

### Slide 26 · 带感应反转的集中式屏障

![Slide 26：采用感应反转（Sense Reversal）优化的集中式屏障代码](/assets/slides/16_synchronization/slide-26.jpg)

**带感应反转的集中式屏障（Centralized barrier with sense reversal）**

```c
struct Barrier_t {
    LOCK lock;
    int  counter;   // 初始化为 0（initialize to 0）
    int  flag;      // 初始化为 0（initialize to 0）
};

int local_sense = 0;  // 每个处理器私有。核心思想：处理器等待 flag 等于自身的 local_sense
                      // (private per processor. Main idea: processors wait for flag
                      //  to be equal to local sense)

// 面向 p 个处理器的屏障（barrier for p processors）
void Barrier(Barrier_t* b, int p) {
    local_sense = (local_sense == 0) ? 1 : 0;
    lock(b->lock);
    int num_arrived = ++(b->counter);
    if (b->counter == p) {        // 最后一个到达者更新 flag（last arriver sets flag）
        unlock(b->lock);
        b->counter = 0;
        b->flag = local_sense;
    }
    else {
        unlock(b->lock);
        while (b.flag != local_sense);  // 等待 flag（wait for flag）
    }
}
```

（注：幻灯片伪代码中 `while (b.flag != local_sense);` 以红色标出以强调仅剩单次自旋；在标准 C/C++ 实现中应写作 `b->flag`，且 `local_sense` 需声明为线程私有变量。）

- **底部总结**：**感应反转优化将两次自旋缩减为一次自旋**（Sense reversal optimization results in one spin instead of two）。由于快线程进入下一轮屏障时仅翻转自己私有的 `local_sense` 而不修改共享 `b->flag`，彻底杜绝了对上一轮尚未离开线程的干扰，同时将每个线程的加锁/解锁次数也减半为一次。

---

### Slide 27 · 集中式屏障的互连流量分析

![Slide 27：集中式屏障的 O(P) 互连流量构成与 O(P) 串行关键路径延迟分析](/assets/slides/16_synchronization/slide-27.jpg)

**集中式屏障：互连流量分析（Centralized barrier: traffic）**

- **每次屏障同步在互连网络上产生 $O(P)$ 的流量**（$O(P)$ traffic on interconnect per barrier）：
  - **全部线程**：共 $2P$ 次写事务用于获取屏障锁并更新计数器——假设底层的锁获取以 $O(1)$ 流量方式实现，则整体为 $O(P)$ 流量（All threads: $2P$ write transactions to obtain barrier lock and update counter ($O(P)$ traffic assuming lock acquisition is implemented in $O(1)$ manner)）。
  - **最后一个线程**：共 $2$ 次写事务用于写入 `flag` 并重置 `counter`——由于存在大量 `flag` 的共享缓存持有者，该写操作引发 $O(P)$ 流量（Last thread: $2$ write transactions to write to the flag and reset the counter ($O(P)$ traffic since there are many sharers of the flag)）。
  - **其余 $P-1$ 个线程**：共 $P-1$ 次事务用于读取更新后的 `flag`（$P-1$ transactions to read updated flag）。
- **但所有线程仍然在单一共享锁上串行化**（But there is still serialization on a single shared lock）：
  - 因此整个屏障操作的**跨度（延迟）为 $O(P)$**（So span (latency) of entire operation is $O(P)$）。
  - **我们能做得更好吗？**（Can we do better?）

---

### Slide 28 · 屏障的组合树实现

![Slide 28：集中式屏障与组合树屏障的结构对比示意图及复杂度特性](/assets/slides/16_synchronization/slide-28.jpg)

**屏障的组合树实现（Combining tree implementation of barrier）**

**结构对比图示说明**：
- **左图（集中式屏障，Centralized Barrier）**：底部一排 7 个处理器节点通过箭头全部直接汇聚指向顶部唯一一个共享节点；左上角红色箭头指向该根节点并标注：**高竞争！（例如单一屏障锁与计数器）**（High contention! (e.g., single barrier lock and counter)）。
- **右图（组合树屏障，Combining Tree Barrier）**：采用分层树形归约结构——底部 4 个叶节点两两分组，分别通过箭头指向中间层的 2 个局部父节点，再由这 2 个父节点汇聚指向顶部的根节点，将集中竞争逐级分散到不同节点上。

**核心特性与执行流程**：
- **组合树能够更充分地利用互连网络拓扑中的并行性**（Combining trees make better use of parallelism in interconnect topologies）：
  - 关键路径跨度（延迟）降至 $\lg(P)$（$\lg(P)$ span (latency)）。
  - 该策略在共享总线（bus）上意义不大，因为所有通信流量最终仍会在单一共享总线上串行化（Strategy makes less sense on a bus (all traffic still serialized on single shared bus)）。
- **屏障获取阶段**（Barrier acquire）：当处理器到达屏障时，对其父节点的计数器执行自增操作（when processor arrives at barrier, performs increment of parent counter）。
  - 该过程（由每个父节点的最后到达者负责）向上递归直至根节点（Process recurses to root）。
- **屏障释放阶段**（Barrier release）：从根节点开始，逐层向下通知各子节点释放屏障（beginning from root, notify children of release）。

---

## 五、后续预告：乐观并发思路（Slide 29）

### Slide 29 · 后续内容预告

![Slide 29：低竞争场景下的乐观并发思路与冲突恢复问题预告](/assets/slides/16_synchronization/slide-29.jpg)

**后续预告……（Coming up…）**

- **设想你有一个竞争程度很低的共享变量**：因此，两个处理器同时进入临界区是**不太可能的**（unlikely）？（Imagine you have a shared variable for which contention is low. So it is unlikely that two processors will enter the critical section at the same time?）
- **你可以抱着乐观的态度，省去加锁的开销**——因为绝大多数情况下，为了保证正确性其实并不需要显式执行互斥机制（You could hope for the best, and avoid the overhead of taking the lock since it is likely that mechanisms for ensuring mutual exclusion are not needed for correctness）：
  - 采取一种“**针对常见情况优化**”（optimize-for-the-common-case）的设计态度。
- **核心问题**：如果你采取了这种乐观方法，但你的假设落空了——在临界区执行到一半时，另一个进程也进入了同一个临界区，将会发生什么？（What happens if you take this approach and you're wrong: in the middle of the critical region, another process enters the same region?）

> 这正是后续课程探讨**无锁并发**与**事务内存**（Transactional Memory）等乐观并发控制机制的出发点。
