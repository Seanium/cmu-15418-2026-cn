本讲（CMU 15-418/15-618 Fall 2026, Lecture 16: *Implementing Synchronization*）系统阐述并行共享内存多处理器中同步原语（Synchronization Primitives）的高效底层实现机制。从硬件原子读-改-写指令（`test_and_set`、`fetch_and_op`、`CAS`/`cmpxchg` 与 `LL/SC`）出发，深入剖析各类自旋锁（TS、TTS、指数退避锁、Ticket 锁、数组锁与 MCS 队列锁）在缓存一致性协议下的总线/互连流量特征，并进一步探讨集中式屏障的竞态缺陷、感应反转优化（Sense Reversal）以及面向大规模互连拓扑的组合树屏障（Combining Tree Barrier）与散布屏障（Dissemination Barrier）。

---

## 1. 同步原语概述与基本分类

### 1.1 早期纯软件互斥方案回顾：Dekker 算法（Slide 2）

在缺乏硬件原子指令的早期多处理器时代，仅依靠普通读写指令实现两个进程间的互斥需要极为精巧的软件协议。以下为经典的 **Dekker 算法**（仅作历史背景参考，源自 Wikipedia）：

```text
variables
    wants_to_enter : array of 2 booleans
    turn : integer

wants_to_enter[0] ← false
wants_to_enter[1] ← false
turn ← 0   // or 1

p0:
    wants_to_enter[0] ← true
    while wants_to_enter[1] {
        if turn ≠ 0 {
            wants_to_enter[0] ← false
            while turn ≠ 0 {
                // busy wait
            }
            wants_to_enter[0] ← true
        }
    }
    // critical section
    ...
    turn ← 1
    wants_to_enter[0] ← false
    // remainder section

p1:
    wants_to_enter[1] ← true
    while wants_to_enter[0] {
        if turn ≠ 1 {
            wants_to_enter[1] ← false
            while turn ≠ 1 {
                // busy wait
            }
            wants_to_enter[1] ← true
        }
    }
    // critical section
    ...
    turn ← 0
    wants_to_enter[1] ← false
    // remainder section
```

此类纯软件互斥算法不仅难以扩展到 $P$ 个处理器，且在现代带有写缓冲（Store Buffer）与乱序执行的处理器上还必须插入昂贵的内存屏障（Memory Fence）来保证顺序一致性。因此，现代多核处理器均在指令集层面提供硬件原子同步原语。

### 1.2 同步原语的两大类别与三阶段模型（Slides 3–4）

本讲的核心主题是**高效实现同步原语**，主要涵盖两类原语：

1. **确保互斥的原语（Primitives for ensuring mutual exclusion）**
   - **锁（Locks）**
   - **原子原语（Atomic primitives）**，例如 `atomic_add`
   - **事务（Transactions）**（将在后续课程中详细介绍）
2. **用于事件通知的原语（Primitives for event signaling）**
   - **屏障（Barriers）**
   - **标志位（Flags）**

任何一次同步事件在架构设计上都可以分解为三个阶段（**Three phases of a synchronization event**）：

1. **获取方法（Acquire method）**：线程如何尝试获得对受保护共享资源的访问权限。
2. **等待算法（Waiting algorithm）**：当共享资源暂时不可用时，线程以何种方式等待访问授权。
3. **释放方法（Release method）**：当线程在同步区域内的工作完成后，如何通知并使能其他线程获得该资源。

### 1.3 忙等待（Busy Waiting）与阻塞（Blocking）的权衡（Slides 5–7）

在等待算法层面，存在两种基本范式：

**忙等待（Busy waiting，又称“自旋 / spinning”）**：线程在处理器上持续循环轮询条件是否成立。

```c
while (condition X not true) {}
// logic that assumes X is true
```

在计算机系统导论（如 CMU 15-213）或操作系统课程中，通常会被教导“忙等待是不好的”，原因在于自旋线程持续占用 CPU 执行周期却不产生有效计算进展，还会消耗处理器功耗并可能妨碍持有资源的线程被调度执行。

**阻塞同步（Blocking synchronization）**：核心思想是，如果线程因无法获取资源而不能继续推进，则应释放当前执行资源（抢占当前运行线程），交给其他就绪线程使用。

```c
if (condition X not true)
    block until true;  // OS scheduler de-schedules thread
                       // (lets another thread use the processor)
```

POSIX 线程库的互斥锁即为典型的阻塞同步接口：

```c
pthread_mutex_t mutex;
pthread_mutex_lock(&mutex);
```

然而，在高性能并行计算场景下，**在以下条件满足时，忙等待反而优于阻塞同步**：

- **调度开销大于预期等待时间**：操作系统陷入内核、保存/恢复上下文及重新调度线程的开销（通常为微秒级）远高于短临界区的等待时间（纳秒级）。
- **处理器资源不需要让渡给其他任务**：在性能关键的并行程序中，通常不会对系统进行过度订阅（oversubscribe），即不会同时运行多个 CPU 密集型进程竞争同一物理核心。
- **重要澄清**：切勿将上述“不进行进程级过度订阅”与**硬件/软件多线程（multi-threading）的价值**相混淆——在同一并行应用内部，交错执行多个线程或任务以隐藏长延迟访存操作（memory latency hiding）依然具有重要意义。

主流操作系统与线程库中提供的自旋锁接口示例：

```c
int lock;
OSSpinLockLock(&lock);   // OSX spin lock

pthread_spinlock_t spin;
pthread_spin_lock(&spin);
```

---

## 2. 硬件原子指令与基础锁实现

### 2.1 热身：简单但错误的锁实现（Slides 8–9）

若不借助硬件原子操作，仅用普通加载与存储指令尝试构造自旋锁：

```asm
lock:
    ld   R0, mem[addr]      // load word into R0
    cmp  R0, #0             // compare R0 to 0
    bnz  lock               // if nonzero jump to top
    st   mem[addr], #1

unlock:
    st   mem[addr], #0      // store 0 to address
```

**核心缺陷**：由于 `LOAD-TEST-STORE` 序列并非原子操作，存在典型的**数据竞争（Data Race）**：

1. Processor 0 加载地址 `X`，观测到值为 `0`；
2. Processor 1 加载地址 `X`，同样观测到值为 `0`；
3. Processor 0 向地址 `X` 写入 `1` 并进入临界区；
4. Processor 1 向地址 `X` 写入 `1` 并同时进入临界区——互斥性彻底失效。

### 2.2 硬件原子原语体系：`test_and_set`、`fetch_and_op`、`CAS` 与 `LL/SC`（Slides 10, 21 及体系结构补充）

为了从硬件上消除 `LOAD-TEST-STORE` 的竞态窗口，现代处理器 ISA 提供原子读-改-写（Read-Modify-Write, RMW）指令，在缓存一致性协议的配合下保证单个缓存行的原子修改：

1. **Test-and-Set（`ts`）**（Slide 10）：原子地读取内存旧值并将其置为 `1`。
   ```asm
   ts R0, mem[addr]       // load mem[addr] into R0
                          // if mem[addr] is 0, set mem[addr] to 1
   ```
2. **Fetch-and-Op（如 `atomic_increment` / `atomic_add` / `fetch_and_store`）**：原子地读取内存旧值并对其施加算术或替换操作（如 x86 的 `lock xadd`、`xchg`），广泛用于 Ticket 锁、数组锁与 MCS 队列锁的入队操作。
3. **Compare-and-Swap / x86 `cmpxchg`**（Slide 21）：在 x86 架构中，`cmpxchg` 配合 `lock` 前缀成为原子操作：
   ```asm
   lock cmpxchg dst, src
   ```
   其中 `dst` 通常为内存地址，`EAX` 为 x86 累加器寄存器，`ZF` 为标志寄存器零标志位，`lock` 前缀确保整个读-比较-写过程的原子性。其语义如下：
   ```c
   if (dst == EAX) {
       ZF = 1;
       dst = src;
   } else {
       ZF = 0;
       EAX = dst;
   }
   ```
   > **课堂自测（Self-check）**：如何仅用 `lock cmpxchg` 实现原子 `test-and-set`？
   > 只需先将 `EAX` 设为 `0`、源操作数寄存器（如 `ECX`）设为 `1`，执行 `lock cmpxchg mem[addr], ECX`。若原内存值为 `0`，则 `mem[addr]` 被原子置 `1` 且 `EAX` 保持为 `0`（`ZF=1`）；若原内存值为 `1`，则内存不变且 `EAX` 被加载为 `1`（`ZF=0`）。返回值即在 `EAX` 中。
4. **Load-Linked / Store-Conditional（`LL/SC`）**（RISC 体系结构标准对等原语，如 ARM `LDXR`/`STXR`、RISC-V `LR`/`SC`、MIPS `LL`/`SC`）：
   - 与单指令 RMW 不同，RISC 架构将原子更新拆分为一对指令：`LL R0, mem[addr]` 加载目标地址并在处理器本地保留寄存器（Reservation Register）中记录该缓存行地址；随后软件对 `R0` 计算新值，再执行 `SC mem[addr], R1`。
   - 仅当从 `LL` 到 `SC` 期间，该缓存行**未收到任何来自其他处理器的失效消息（Invalidation）且未发生上下文切换/异常**时，`SC` 才成功写入并返回 `1`；否则写入失败并返回 `0`，软件循环重试。`LL/SC` 可以灵活合成 `test_and_set`、`fetch_and_op` 与 `CAS`，且在硬件上天然避免了经典的 ABA 指针误判问题（因为缓存行一旦被其他核修改即触发失效，破坏保留状态）。

### 2.3 基于 Test-and-Set 的自旋锁及其一致性流量分析（Slides 10–14）

利用原子 `ts` 指令即可构造出正确但极其朴素的 **Test-and-Set（TS）锁**：

```asm
lock:
    ts   R0, mem[addr]        // load word into R0
    bnz  R0, lock             // if 0, lock obtained

unlock:
    st   mem[addr], #0        // store 0 to address
```

尽管该实现保证了互斥正确性，但在共享总线监听缓存一致性协议（如 MSI/MESI）下，其**一致性流量（Coherence Traffic）**灾难性地高：

![Slide 11：Test-and-Set 锁在三核系统（P0、P1、P2）上的缓存一致性流量时序图。P0 执行 T&S 发出 BusRdX 将锁置 1 并进入橙色持锁区间后，P1 与 P2 每次自旋重试 T&S 都会向总线发送 BusRdX，导致全系统反复出现 Invalidate line；即使 T&S 失败，P0 缓存中的锁行也被立即失效，直到 P0 释放锁时还必须再次竞争总线发起 BusRdX 才能将锁写回 0](/assets/images/16_synchronization_s11.png)

**课堂理解检验（Slide 12）**：
- **问题 1**：在上图（Slide 11）中，运行于 P0 的线程持有锁的时间跨度是多长？
  - **分析**：即图中橙色阴影标注的整个区间——从 P0 首次执行 `T&S` 成功将缓存行更新为 `1` 开始，一直持续到 P0 释放锁、再次发出 `BusRdX` 并将缓存行更新为 `0` 为止。
- **问题 2**：在哪些时间点上，P0 的本地缓存中保存有该锁变量所在缓存行的有效副本？
  - **分析**：仅在**极短暂的两个瞬间**——刚把锁置 `1` 之后到 P1 发出下一次 `BusRdX` 失效 P0 缓存行之前，以及 P0 释放锁重新拿到写权限写 `0` 之后到 P1 随即发起 `BusRdX` 抢锁之前！在持有锁的绝大部分时间里，P0 的缓存中该锁行处于 `Invalid` 状态。

**TS 锁性能实测特征（Slide 13）**：
考虑如下基准测试（图源：Culler, Singh, and Gupta）：$P$ 个处理器合计执行总数为 $N$ 次的 `lock(L); critical-section(c); unlock(L);` 序列，绘图时剔除临界区执行时间，仅度量获取与释放锁的纯开销：

```c
lock(L);
critical-section(c)
unlock(L);
```

随着处理器数量 $P$ 增加，执行时间急剧攀升，背后存在两重恶性退化：
1. **总线争用直接拉长锁交接时间**：锁持有者在 `unlock` 时也必须等待抢占总线（发送 `BusRdX`）才能将锁置 `0`，被大量等待者的无效 `T&S` 流量阻塞。
2. **未在图中显式体现的隐性代价**：总线带宽被自旋流量打满后，**临界区内部自身的访存指令也会因总线争用而被显著拖慢**，从而进一步延长持锁时间，形成正反馈雪崩。

**理想锁的性能评价维度（Slide 14）**：

![Slide 14：理想锁的五大性能特征——低延迟、低互连流量、可扩展性、低存储开销与公平性，以及对简单 Test-and-Set 锁的综合评估（无竞争低延迟、低存储，但高流量、差扩展性且无公平性保证）](/assets/images/16_synchronization_s14.png)

总结理想锁应具备的五项核心特质：
1. **低延迟（Low latency）**：当锁空闲且无其他处理器竞争时，请求者能够以极低延迟获得锁。
2. **低互连流量（Low interconnect traffic）**：当所有处理器同时竞争锁时，它们应以尽可能少的互连通信量依次获得锁。
3. **可扩展性（Scalability）**：延迟与通信流量应随处理器规模 $P$ 合理缩放。
4. **低存储开销（Low storage cost）**：每个锁对象占用的内存空间应尽可能小。
5. **公平性（Fairness）**：避免线程饥饿（starvation）或严重不公；一种理想准则是按请求到达的先后顺序（FIFO）授予锁。

按照上述标准评估**简单 TS 锁**：低竞争下延迟低、存储开销极低（仅 1 个 `int`），但互连流量极高、可扩展性差、且没有任何公平性机制。

---

## 3. 可扩展自旋锁的演进

### 3.1 Test-and-Test-and-Set（TTS）锁（Slides 15–17）

TS 锁的核心病根在于：等待者在锁明显仍被占用时，仍不断执行具备写语义的原子指令（`BusRdX`）。**Test-and-Test-and-Set（TTS）锁**将“等待锁释放”改为普通读自旋，仅在观测到锁变为 `0` 时才发起原子 `test_and_set`：

```c
void Lock(int* lock) {
    while (1) {
        while (*lock != 0);              // while another processor has the lock...
        if (test_and_set(*lock) == 0)    // when lock is released, try to acquire it
            return;
    }
}

void Unlock(volatile int* lock) {
    *lock = 0;
}
```

**TTS 锁的缓存一致性流量过程（Slide 16）**：
以三核系统（Processor 1、Processor 2、Processor 3）为例：
1. **P1 持锁期间**：P1 通过 `BusRdX` 将锁置 `1`。P2 和 P3 首次执行 `while (*lock != 0)` 时各自发出一次 `BusRd`，将锁行加载到本地缓存进入共享态（`S`）。此后 P2 和 P3 的无数次轮询全部命中本地缓存（`[Many reads from local cache]`），**在 P1 持锁期间不产生任何总线流量**。
2. **P1 释放锁时**：P1 发出 `BusRdX` 将锁置 `0`，同时使 P2 和 P3 缓存中的共享副本全部失效（`Invalidate line`）。
3. **释放后的竞争风暴**：P2 和 P3 随即发生读缺失，各自发出 `BusRd` 读到 `0`，随后几乎同时发起 `T&S`（各自产生 `BusRdX`）。假设 P2 率先抢到总线将锁更新为 `1`，则使 P3 的缓存行再次失效；随后 P3 的 `BusRdX` 获得执行权，但 `t&s` 失败（读到 `1`），只能回退到外层循环继续本地读自旋。

![Slide 17：Test-and-Test-and-Set 锁的特性总结——无竞争延迟略高于 TS 锁，但显著降低互连流量（每次锁释放对每个等待处理器产生一次失效，即 O(P) 次失效；若所有处理器均缓存该锁则总互连流量为 O(P²)，优于 TS 锁的每次测试即失效），可扩展性更好，存储开销仍为一个 int，但依旧缺乏公平性保证](/assets/images/16_synchronization_s17.png)

### 3.2 带指数退避的 Test-and-Set 锁（Slide 18）

另一种降低总线争用的思路是**退避（Back-off）**：当尝试获取锁失败时，先主动延迟一段时间再重试，并将延迟时间指数倍增：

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

其性能与行为特征如下：
- **延迟**：无竞争延迟与 TS 锁完全相同；但在**有竞争情况下延迟可能更高**——因为锁已经释放时，等待线程可能正处于较长的 `delay(amount)` 休眠期，导致锁短暂空置。
- **流量与可扩展性**：不再持续高频冲击总线，产生的流量远低于朴素 TS 锁，因此可扩展性得到改善。
- **存储开销**：保持不变（仍为 1 个 `int`）。
- **公平性缺陷**：指数退避会造成**严重的非公平性与饥饿**——新到达的请求者初始退避间隔很短（`amount = 1`），重试频率远高于已经等待很久、退避间隔已成倍拉长的老线程，导致后来者不断插队。

### 3.3 票据锁（Ticket Lock）（Slide 19）

TS 与 TTS 系列锁的根本缺陷在于：**锁释放的瞬间，所有等待处理器都会同时发起 `test_and_set` 抢占锁**。**Ticket 锁**通过分发递增票号将竞争彻底有序化：

```c
struct lock {
    volatile int next_ticket;
    volatile int now_serving;
};

void Lock(lock* l) {
    int my_ticket = atomic_increment(&l->next_ticket);   // take a “ticket”
    while (my_ticket != l->now_serving);                 // wait for number
}                                                        // to be called

void unlock(lock* l) {
    l->now_serving++;
}
```

核心优势与开销特征：
- **释放唤醒无需原子写**：线程入队时仅执行一次 `atomic_increment` 取号，随后自旋读取 `now_serving`。当轮到自己时，仅通过一次普通读判断相等即可直接进入临界区，彻底消除了释放瞬间的 `BusRdX` 惊群。
- **严格的 FIFO 公平性**：严格按照取号顺序授予锁，彻底杜绝饥饿。
- **互连流量**：每次锁释放（`now_serving++`）仅产生 **1 次失效写入**，但由于所有 $P-1$ 个等待处理器都共享缓存了 `now_serving` 所在的缓存行，该写入会失效所有等待者的副本并触发 $P-1$ 次读缺失重载，因此每次释放仍产生 **$O(P)$ 的互连流量**。

### 3.4 数组锁（Array-Based Lock / Anderson Lock）（Slide 20）

为了将每次锁释放的互连流量从 $O(P)$ 进一步降至 $O(1)$，关键思想是**让每个等待处理器在彼此不同的内存地址（且位于不同缓存行）上自旋**，在尝试获取锁时利用原子操作为自己分配独立槽位：

```c
struct lock {
    volatile padded_int status[P];    // padded to keep off same cache line
    volatile int head;
};

int my_element;

void Lock(lock* l) {
    my_element = atomic_circ_increment(&l->head);    // assume circular increment
    while (l->status[my_element] == 1);
}

void unlock(lock* l) {
    l->status[my_element] = 1;
    l->status[circ_next(my_element)] = 0;            // next() gives next index
}
```

其中初始状态设为 `status[0] = 0`，其余 `status[1..P-1] = 1`；每个数组元素 `padded_int` 均填充至完整缓存行大小（如 64 字节）以彻底避免伪共享（False Sharing）。

- **互连流量**：每次锁释放仅写入 `status[circ_next(my_element)] = 0`，只失效**下一个后继处理器**本地缓存中的那一条缓存行，因此每次释放的互连流量降至 **$O(1)$**。
- **局限性**：
  1. **空间复杂度线性增长**：每个锁实例都需要 $O(P)$ 个缓存行的静态空间，当系统核数很大或存在海量细粒度锁时，内存占用急剧膨胀。
  2. **原子循环自增更复杂**：`atomic_circ_increment` 比普通递增更复杂（硬件延迟更高，通常需用 `CAS` 或 2 的幂次取模实现）。

### 3.5 基于队列的锁（MCS 队列锁，Slide 22）

为了同时实现 **$O(1)$ 释放互连流量**、**严格的 FIFO 公平性**以及**每锁 $O(1)$ 的存储开销**，Mellor-Crummey 与 Scott 提出了 **MCS 队列锁（Queue-based Lock）**。其核心思想是动态构造一个等待者链表：每个尝试加锁的线程在本地（如自身线程栈或本地 NUMA 节点内存）分配一个私有节点 `mlock`（包含状态位 `state` 与后继指针 `next`），并在自己的本地节点上自旋等待：

- `glock`：全局锁指针（指向等待队列的尾节点，空闲时为 `NULL`）。
- `mlock`：当前线程私有锁节点（包含 `state` 与 `next` 指针）。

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
        ; // SPIN
}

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

> **实现要点说明**：上述 `ATOMIC()` 块在硬件上对应单条原子交换指令（`prev = atomic_swap(glock, mlock)`，即原队列尾指针存入 `prev` 并将 `*glock` 更新为 `mlock`）。释放时若发现 `mlock->next == NULL`，不能直接将 `*glock` 置 `NULL`，必须通过 `CMPXCHG(glock, mlock, NULL)` 检查期间是否有新线程已将自己挂载到队尾；若 `CMPXCHG` 失败，说明新后继已更新 `*glock` 但尚未完成 `prev->next = mlock` 的指针链接，因此通过 `do ... while (1)` 循环短暂等待直至 `mlock->next` 非空，再精准唤醒后继节点。

---

## 4. 屏障（Barrier）的高效实现

### 4.1 朴素集中式屏障及其重用缺陷（Slides 23–24）

屏障用于确保所有 $P$ 个参与线程都抵达同步点后，才能共同进入下一阶段计算。基于共享计数器的最简单集中式屏障（Centralized Barrier）写法如下：

```c
struct Barrier_t {
    LOCK lock;
    int counter;   // initialize to 0
    int flag;      // the flag field should probably be padded to
                   // sit on its own cache line. Why?
};

// barrier for p processors
void Barrier(Barrier_t* b, int p) {
    lock(b->lock);
    if (b->counter == 0) {
        b->flag = 0;       // first thread arriving at barrier clears flag
    }
    int num_arrived = ++(b->counter);
    unlock(b->lock);

    if (num_arrived == p) {  // last arriver sets flag
        b->counter = 0;
        b->flag = 1;
    }
    else {
        while (b->flag == 0);  // wait for flag
    }
}
```

> **缓存行填充问题**：为何 `flag` 字段通常应当填充使其独占一条缓存行？因为等待线程都在反复轮询读取 `b->flag`，若 `flag` 与 `lock` 或 `counter` 共享同一缓存行，则后续线程加锁修改 `counter` 时会产生伪共享（False Sharing），反复使正在自旋读 `flag` 的线程的缓存行失效，引发不必要的总线流量。

**上述实现是否正确？**考虑连续调用两次同一屏障的经典场景：

```c
do stuff ...
Barrier(b, P);
do more stuff ...
Barrier(b, P);
```

答案是**不正确（会导致死锁）**！设想最后一个到达第一次 `Barrier` 的线程将 `b->counter` 重置为 `0` 并置 `b->flag = 1` 后，某个反应迅速的线程立即离开第一次 `Barrier`，快速执行完 `do more stuff ...` 并率先进入第二次 `Barrier`。此时它看到 `b->counter == 0`，于是将 `b->flag` 重新清零为 `0`！而此时若还有其他较慢的线程尚未从第一次 `Barrier` 的 `while (b->flag == 0);` 中观测到 `1` 并退出，这些慢线程将永远困在第一次 `Barrier` 的自旋中，而快线程则在第二次 `Barrier` 永远等不到它们——系统彻底死锁。

### 4.2 正确的集中式屏障：双计数器法（Slide 25）

修正上述竞态的一种直接思路是引入两个计数器——**到达计数器（`arrive_counter`）**与**离开计数器（`leave_counter`）**：确保所有线程都已经彻底离开第一次屏障之后，才允许率先到达第二次屏障的线程清零 `flag`。

```c
struct Barrier_t {
    LOCK lock;
    int arrive_counter;   // initialize to 0 (number of threads that have arrived)
    int leave_counter;    // initialize to P (number of threads that have left barrier)
    int flag;
};

// barrier for p processors
void Barrier(Barrier_t* b, int p) {
    lock(b->lock);
    if (b->arrive_counter == 0) {   // if first to arrive...
        if (b->leave_counter == P) {  // check to make sure no other threads “still in barrier”
            b->flag = 0;               // first arriving thread clears flag
        } else {
            unlock(lock);
            while (b->leave_counter != P);  // wait for all threads to leave before clearing
            lock(lock);
            b->flag = 0;                // first arriving thread clears flag
        }
    }
    int num_arrived = ++(b->arrive_counter);
    unlock(b->lock);

    if (num_arrived == p) {  // last arriver sets flag
        b->arrive_counter = 0;
        b->leave_counter = 1;
        b->flag = 1;
    }
    else {
        while (b->flag == 0);  // wait for flag
        lock(b->lock);
        b->leave_counter++;
        unlock(b->lock);
    }
}
```

尽管该方案解决了提前清零 `flag` 的核心思想，但它带来了显著额外开销：每个非末位线程每次屏障需要**两次加锁/解锁**，且率先进入下一轮屏障的线程可能需要经历**两次自旋等待**（先等 `leave_counter == P`，再等 `flag != 0`）。

### 4.3 感应反转集中式屏障（Sense-Reversing Barrier，Slide 26）

**感应反转（Sense Reversal）**以极为优雅的方式消除了“需要清零共享 `flag`”的需求：每个处理器维护一个私有的局部感应变量 `local_sense`（初始为 `0`），每次进入屏障时将其在 `0` 和 `1` 之间翻转，等待共享 `flag` 等于自己的 `local_sense`。

```c
struct Barrier_t {
    LOCK lock;
    int  counter;   // initialize to 0
    int  flag;      // initialize to 0
};

int local_sense = 0;  // private per processor. Main idea: processors wait for flag
                      // to be equal to local sense

// barrier for p processors
void Barrier(Barrier_t* b, int p) {
    local_sense = (local_sense == 0) ? 1 : 0;
    lock(b->lock);
    int num_arrived = ++(b->counter);
    if (b->counter == p) {  // last arriver sets flag
        unlock(b->lock);
        b->counter = 0;
        b->flag = local_sense;
    }
    else {
        unlock(b->lock);
        while (b.flag != local_sense);  // wait for flag
    }
}
```

（注：实际 C/C++ 代码中 `while (b.flag != local_sense);` 应写作指针访问 `b->flag`，且 `local_sense` 为每线程私有变量，如 `thread_local`。）

**感应反转优化效果**：所有线程均从两次自旋缩减为**单次自旋**，且每个线程每次屏障只需**一次加锁/解锁**。即使快线程立即进入第二次屏障，它翻转自己的 `local_sense`（变为与当前 `b->flag` 相反的值）并直接等待，绝不会篡改仍在被第一次屏障慢线程读取的 `b->flag` 值！

### 4.4 集中式屏障的流量与关键路径瓶颈（Slide 27）

即便采用最优的感应反转集中式屏障，其在每次同步中的互连流量与延迟仍存在固有限制：

- **每次屏障产生 $O(P)$ 的互连流量**：
  1. **全部 $P$ 个线程**：共 $2P$ 次写事务用于获取屏障锁并更新计数器（假设底层锁获取本身以 $O(1)$ 流量实现，如 MCS 锁）。
  2. **最后一个到达的线程**：共 $2$ 次写事务用于更新 `flag` 和重置 `counter`（由于大量处理器共享缓存了 `flag`，该次写入会引发 $O(P)$ 级别的失效流量）。
  3. **其余 $P-1$ 个线程**：共 $P-1$ 次读事务用于重新加载更新后的 `flag`。
- **串行化关键路径（Span / Latency）瓶颈**：所有 $P$ 个线程必须在**单个共享锁与共享计数器**上串行排队，因此整个屏障操作的关键路径延迟（Span）为 **$O(P)$**。在拥有数十乃至数百核心的大规模多处理器上，如何突破 $O(P)$ 的延迟上限？

### 4.5 组合树屏障（Combining Tree Barrier，Slide 28）

**组合树屏障（Combining Tree Barrier）**将单一的集中式计数器拆分为一棵 $k$ 叉树（例如二叉树），从而充分利用片上网格、胖树等具备高并行通信能力的互连网络拓扑：

- **关键路径延迟（Span / Latency）**：由集中式的 $O(P)$ 降至 **$O(\lg P)$**。
- **拓扑依赖性**：该策略在单条共享总线（Bus）上意义不大（因为所有流量最终仍会被单一共享总线串行化），但在 2D Mesh、Torus、Fat-Tree 或分布式共享内存互连上能释放显著的并发增益。
- **两阶段执行机制**：
  1. **屏障获取（Barrier acquire / 汇聚上升阶段）**：当处理器到达屏障时，对其所属父节点的局部计数器执行加一操作。只有成为该父节点**最后一个到达的子节点**的处理器，才继续向更上一层的父节点递归执行加一，直至抵达根节点（Root）。
  2. **屏障释放（Barrier release / 广播下降阶段）**：根节点全部汇聚完成后，自顶向下逐层修改子节点的释放标志位（结合感应反转），通知各子树中的等待处理器退出屏障。

### 4.6 拓展：散布屏障（Dissemination Barrier）

在多核及大规模并行体系结构中，除组合树屏障外，另一种经典的 $O(\log P)$ 延迟无树根瓶颈实现是 **散布屏障（Dissemination Barrier，Hensgen-Finkel-Manber 算法）**：

- **核心机制**：无需全局根节点，也无需区分上升与下降两个阶段，共执行 $R = \lceil \log_2 P \rceil$ 轮点对点通知。
- **第 $k$ 轮行为（$k = 0, 1, \dots, R-1$）**：
  - 每个处理器 $i$ 向目标处理器 $(i + 2^k) \bmod P$ 发送抵达信号（翻转该目标处理器私有的第 $k$ 轮标志位）；
  - 同时自旋等待来自前驱处理器 $(i - 2^k) \bmod P$ 的抵达信号（结合本地 `sense` 避免重用竞态）。
- **传递性证明与性能特征**：第 $k$ 轮结束后，处理器 $i$ 确信 $[i - 2^{k+1} + 1, i] \pmod P$ 范围内的所有处理器均已到达屏障；经过 $\lceil \log_2 P \rceil$ 轮后，每个处理器都隐式获知全体 $P$ 个处理器均已抵达，可直接继续执行。
- **与组合树对比**：散布屏障仅需 $\lceil \log_2 P \rceil$ 步（约为二叉树上升+下降总步数 $2\log_2 P$ 的一半），且每轮通信完全对称、无单一热点节点，每个线程仅在本地私有标志位上自旋；其代价是总消息数为 $O(P \log P)$（略高于组合树的 $O(P)$）。

---

## 5. 后续预告：从悲观互斥走向乐观并发（Slide 29）

![Slide 29：课程后续预告——面向低竞争共享变量的乐观并发思路：既然两个处理器同时进入临界区的概率极低，能否“按常见情况优化”而省略加锁开销？若乐观假设落空、发生并发冲突又该如何处理？](/assets/images/16_synchronization_s29.png)

设想这样一个常见场景：某个共享变量的竞争程度很低，两个处理器**不太可能（unlikely）**同时进入对应的临界区。
- 我们可以秉持乐观策略——遵循计算机体系结构中经典的**“针对常见情况优化（optimize-for-the-common-case）”**原则，跳过获取锁的同步开销，因为绝大多数时候并不需要显式互斥来维持正确性。
- **核心问题**：如果采取这种乐观策略，但假设落空——在某线程执行临界区中途，另一个处理器也进入了同一临界区，系统应当如何检测冲突并恢复正确性？

这一问题将直接引出后续两讲的核心主题：**无锁并发数据结构（Lock-Free Data Structures）**与**事务内存（Transactional Memory, HTM/STM）**。
