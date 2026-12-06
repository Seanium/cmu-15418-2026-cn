如果说 [Lecture 06 并行分解思维四步法](../06_progbasics/) 确立了「分解 $\to$ 分配 $\to$ 编排 $\to$ 映射」的并行软件设计骨架，那么本讲（`07_progperf1`，对应 CMU 15-418/618 Fall 2026 官方课件 *Performance Optimization Part 1: Work Distribution and Scheduling*）便直击多核共享内存系统最棘手的运行时核心矛盾：**当任务数量未知、单任务耗时剧烈波动甚至计算图在运行期动态生长时，如何在极低的同步与通信成本下，让全部处理器核心持续满载运行？**

本精学导读从第一性原理出发，沿着「静态到动态的先验知识光谱 $\to$ 集中式队列的最优粒度解析解与饱和阈值 $\to$ 分布式队列与 Fork-Join 延续窃取的空间界 $\to$ Chase-Lev 无锁双端队列的微架构内存序 $\to$ 随机工作窃取期望时间上界证明」的主线，完整构建现代多核调度器（Cilk、TBB、OpenMP Tasks、Go/Tokio/Rayon）的底层工程心智模型。

---

## 核心脉络与直觉建立

### 1. 并行性能优化的「不可能三角」与工程第一铁律

Slide 2 开宗明义指出，并行程序调优不是一次性静态决策，而是不断迭代精炼**分解**（Decomposition）、**分配**（Assignment）与**编排**（Orchestration）的闭环过程。所有调度设计都受制于三个彼此拮抗的物理目标：

1. **负载均衡（Balance Workload）**：尽量让所有处理单元同时开始、同时结束，杜绝核心在屏障前空转。
2. **减少通信（Reduce Communication）**：避免任务和工作集在核间频繁迁移，消除因远端缓存拉取（Cache Miss / Coherence Traffic）引发的流水线停顿（详见 [L08 局部性与通信优化](../08_progperf2/) 与 [L10 缓存一致性](../10_cachecoherence/)）。
3. **压缩额外开销（Reduce Extra Work）**：降低为暴露并行度、维护任务队列、执行加锁/原子操作以及动态划分所引入的纯调度成本——这些开销在单线程串行程序中根本不存在。

这三者构成典型的工程「不可能三角」：为了把负载切匀，直觉上会把任务切得极细并集中动态分发；但过细的粒度立刻引爆锁竞争与额外调度指令，同时任务随机落入任意核心会彻底摧毁 L1/L2 私有缓存局部性。

<div class="callout" markdown="1">

**工程第一铁律（Slide 3 · TIP #1）：先写最简方案，实测后再决定是否升级**

在动手实现无锁双端队列或复杂任务图之前，必须牢记课程给出的头号实战准则：
- **先实现最简单的静态或粗粒度方案，再用真实硬件测量剖析瓶颈**；如果最简方案已经吃满目标机器算力，就到此为止。
- **什么是「可扩展」**？课程给出了极其务实的工程定义：**「My solution scales」等价于「你的代码扩展到了你实际需要运行的核数」**。如果目标部署环境只是 4 核或 8 核桌面 CPU，强行引入拆分出上万个微任务的动态调度框架，往往只会带来无谓的代码复杂度与同步开销负优化。

</div>

### 2. 负载不均的 Amdahl 放大效应

为什么哪怕看似微小的负载不均，也会迅速腰斩多核系统的扩展效率？Slide 4 给出了极具震撼力的直观刻画：在 4 核系统（`P1`–`P4`）上，如果最慢的核心 `P4` 比其余三核多承担了 **20%** 的计算量，当 `P1`–`P3` 全部完工并在同步点空转时，`P4` 仍在独自运行。

这段孤立的尾部拖尾时间看似只占整个程序总计算量的 **约 5%**（即 Amdahl 定律中的等效串行占比 $s \approx 0.05$），却已经占据了整个并行执行墙钟时间的近 **17%–20%**。一旦核心数扩展到 32 核或 64 核，只要有任意一颗核掉队 20%，其余 63 颗核就会被强行按在屏障前陪跑，整机并行效率立刻跌破 84%，相当于白白浪费了超过 10 颗完整物理核的硅片与供电预算。

### 3. 核心直觉：静态与动态不是二选一，而是「先验知识」的连续光谱

Slide 20 点破了一个常见认知误区：**静态分配与动态分配绝非非黑即白的二元对立，而是依据「程序员对工作负载的先验知识有多充分」展开的一条连续设计光谱**。底层第一性原理极为朴素：**尽可能把已知的负载信息静态编码进分配规则，只在真正不可预测的维度上支付动态同步成本**。

| 调度范式 | 对负载的先验知识要求 | 运行时同步开销 | 缓存与数据局部性 | 典型负载与工业代表 |
| :--- | :--- | :--- | :--- | :--- |
| **静态分配**（Static） | 任务数与耗时完全已知（或统计均值一致） | 几乎为零（仅初始化索引运算） | 极高（核与数据区域固定绑定） | 规则 2D 网格求解器（Blocked / Interleaved）、稠密矩阵乘、`#pragma omp parallel for schedule(static)` |
| **半静态分配**（Semi-Static） | 近期历史可预测近期未来，负载随时间缓慢演进 | 低（周期性 Profiling 与重分区） | 高（相邻重分区窗口内稳定） | 自适应网格加密（AMR）、N-body / 分子动力学粒子模拟、图计算定期重划分 |
| **集中式动态队列**（Centralized Dynamic） | 任务耗时或总量未知，但单任务耗时远大于入队/出队锁延迟 | 每次领任务均争用同一全局临界区 | 较差（任务落核随机） | 素数判定、光线追踪粗粒度切片、`schedule(dynamic, chunk)` |
| **智能顺序 / 递减分块**（LPT / GSS） | 已知任务相对耗时排序，或已知剩余总迭代数 $R$ | 显著低于细粒度集中队列 | 中等 | 渲染帧耗时排序分发、OpenMP `schedule(guided)` |
| **分布式工作窃取**（Work-Stealing） | 无需先验耗时，且原生支持运行期递归生成子任务 | 仅在空闲窃取时跨核同步；常规本地操作近零争用 | 极高（本地 LIFO 深度优先复用 L1D 热缓存） | Cilk Plus、Intel TBB、OpenMP Tasks、Go Goroutine、Rust Rayon / Tokio |
| **显式依赖任务图**（Task Graph DAG） | 任务间存在显式前驱/后继偏序依赖 | 维护任务依赖入度计数与就绪队列 | 依赖局部性感知调度策略 | `enqueue_task(bar, foo_handle)`、CUDA Graphs、Taskflow / Legion |

尤其需要注意的是，**静态分配并不要求所有任务耗时相等**（Slides 5–7）：只要任务耗时在运行前（未必是编译期，也可以是读取输入参数后的运行初始化期）可预测，程序员完全可以通过预先配平组合，用零运行时开销把不等长的任务拼出近乎完全齐平的执行时间线：

![图 1（Slide 7）：任务代价不等但预先可知时的静态分配——4 个处理器 P1 至 P4 各自静态分配了长度不等的 4 个任务（深蓝色竖条），通过合理组合使各处理器总执行时间（浅蓝色背景块）基本齐平](/assets/images/07_progperf1_s07.png)

### 4. 全讲系统栈知识图谱

从编程抽象到底层微架构硬件，本讲全部知识点构成如下四层贯通体系：

```text
[应用并行范式层]  数据并行 (OpenMP/CUDA/ISPC) │ 显式线程 (Pthreads) │ 递归分治 Fork-Join (Cilk Plus)
                                                    │
                                                    ▼
[任务分配策略层]  Static ──► Semi-Static ──► Centralized Dynamic (B*) ──► LPT / Guided ──► Task DAG
                                                    │
                                                    ▼
[运行时调度引擎]  固定规模工作线程池 (1 Worker/HW Context)
                  ├── 策略选择：延续窃取 (Continuation Stealing, DFS, S_P <= P·S_1)
                  ├── 队列结构：每核双端队列 (Owner 底部 LIFO / Thief 顶部 FIFO)
                  └── 受害者策略：纯随机挑选 (Randomized Work-Stealing, E[T_P] = T_1/P + O(T_∞))
                                                    │
                                                    ▼
[微架构硬件约束]  L1/L2 私有缓存局部性 │ 64B 缓存行对齐 (防伪共享) │ MESI 总线争用 │ x86 TSO Store Buffer
```

本讲与后续章节紧密咬合：跨核数据迁移的量化分析将在 [L08 性能优化 II：局部性](../08_progperf2/) 展开；Work/Span 扩展性框架将在 [L09 并行性能量化分析](../09_p_analysis/) 系统化；无锁队列的并发原子原语与内存屏障微架构机理则直接呼应 [L16 同步原语与锁实现](../16_synchronization/)、[L17 无锁数据结构设计](../17_lockfree/) 与 [L20 内存一致性模型](../20_consistency/)。

---

## 关键机制、数学推导与代码剖析

### 1. 负载不均量化、最优任务粒度推导与吞吐饱和临界点

#### （1）负载不均的精确效率损失公式

设有 $P$ 个同构处理器。设其余 $P - 1$ 个处理器各承担工作量 $w$，而最慢的 1 个处理器（如 Slide 4 的 `P4`）多承担了相对比例 $\delta > 0$ 的工作，即 $(1 + \delta)w$。则：
- 程序总工作量 $W = (P - 1)w + (1 + \delta)w = (P + \delta)w$；
- 墙钟并行完成时间被最慢核锁死为 $T_P = (1 + \delta)w$；
- 实际加速比与并行效率为：

$$S(P) = \frac{W}{T_P} = \frac{P + \delta}{1 + \delta}, \qquad E(P) = \frac{S(P)}{P} = \frac{1 + \delta/P}{1 + \delta}$$

代入 Slide 4 的数据（$P = 4, \delta = 0.20$）：
- 尾部孤立串行工作量占总工作量比例：$\frac{\delta}{P + \delta} = \frac{0.2}{4.2} \approx 4.76\% \approx 5\%$；
- 拖尾时间占总并行墙钟时间比例：$\frac{\delta}{1 + \delta} = \frac{0.2}{1.2} \approx 16.7\%$（相对其余核耗时多出 $20\%$）；
- 并行效率已从 $100\%$ 滑落至 $E(4) = \frac{1.05}{1.20} = 87.5\%$。当 $P \to \infty$ 时，单核多出 $\delta$ 的工作会将效率上界永久锁死在 $\frac{1}{1+\delta}$。

#### （2）集中式动态队列：粒度折衷与最优块大小 $B^*$ 推导

当单任务耗时不可预测时（如 Slide 9 的素数检测 `is_prime[i] = test_primality(x[i])`），需要动态分配。将 Slide 11 的细粒度实现与 Slide 12 的粗粒度分块实现并置对比，能清晰看到同步开销的演进：

```cpp
// Slide 11 vs. Slide 12：共享计数器动态分发（SPMD 共享地址空间模型）
const int N = 1024;
const int GRANULARITY = 10;   // 细粒度取 1；粗粒度取 B（如 10）
LOCK counter_lock;            // 生产环境通常用 std::atomic<int>::fetch_add(B) 替代互斥锁
int counter = 0;

while (true) {
    int i;
    lock(counter_lock);       // <-- 严格串行临界区！属于单线程版不存在的额外开销
    i = counter;
    counter += GRANULARITY;
    unlock(counter_lock);

    if (i >= N) break;
    int end = std::min(i + GRANULARITY, N);
    for (int j = i; j < end; j++) {
        is_prime[j] = test_primality(x[j]);
    }
}
```

临界区耗时不仅增加了总工作量，更致命的是它在所有核心间**完全串行化**（受 Amdahl 定律硬约束）。下面对块大小（Chunk Size）$B$ 进行严格优化建模：
- 设总微任务数为 $N$，单元素平均计算耗时为 $t_w$，总串行计算量 $W = N t_w$，处理器核数为 $P$；
- 每次领取的任务块大小为 $B$（$1 \le B \le N/P$），总块数 $M = N / B$；
- 单次通过全局临界区（加解锁或硬件 `LOCK XADD` 跨核缓存行迁移）产生的串行服务时间为 $t_s$。

两项互相拉扯的额外时间开销分别为：
1. **全局同步串行开销**：所有 $M$ 次任务领取必须在同一共享锁/原子缓存行上严格排队，不可重叠：
   $$T_{\text{sync}}(B) = M \cdot t_s = \frac{N}{B} t_s$$
2. **尾部负载不均衡开销**：任务领空后，最后一块大小为 $B$ 的任务仍在某核执行而其余 $P - 1$ 核已空转。最坏情形尾部空转为 $\frac{P-1}{P} B t_w \approx B t_w$，均匀到达期望情形约为 $\frac{1}{2} B t_w$。引入尾延迟系数 $\alpha \in [\frac{1}{2}, 1]$：
   $$T_{\text{imbalance}}(B) = \alpha B t_w$$

超出理想并行时间 $T_{\text{ideal}} = \frac{N t_w}{P}$ 的总额外时间开销为：

$$T_{\text{overhead}}(B) = \alpha B t_w + \frac{N}{B} t_s$$

对 $B$ 求导并令其为零（二阶导 $\frac{2N t_s}{B^3} > 0$，保证全局唯一极小值）：

$$\frac{\mathrm{d} T_{\text{overhead}}}{\mathrm{d} B} = \alpha t_w - \frac{N t_s}{B^2} = 0 \implies B^* = \sqrt{\frac{N t_s}{\alpha t_w}}$$

代回原式得到**理论最小额外开销**及**相对开销占比** $\rho^*$：

$$T_{\text{overhead}}(B^*) = 2\sqrt{\alpha N t_w t_s}, \qquad \rho^* = \frac{T_{\text{overhead}}(B^*)}{T_{\text{ideal}}} = 2 P \sqrt{\frac{\alpha t_s}{N t_w}}$$

这一解析解直接给出了两条指导多核系统设计的硬结论：
- **平方根缩放律**：最优粒度 $B^* \propto \sqrt{t_s / t_w}$。当跨 NUMA Socket 同步延迟 $t_s$ 飙升或单元素计算量 $t_w$ 很微小时，必须按平方根规律放大任务块。
- **集中式队列的可扩展性天花板**：即便已经精准调优至 $B^*$，相对开销 $\rho^*$ 仍然**随核心数 $P$ 线性恶化**！核数足够大时，集中式固定分块必然触及物理极限。

<div class="callout" markdown="1">

**硬件排队论判据：集中式队列的吞吐饱和临界点（Saturation Threshold）**

除上述总开销极值外，集中式队列还存在一个极易触发的**负扩展崩溃悬崖**。每个核心执行完一块耗时 $B t_w$，因此 $P$ 个核心向共享计数器发起请求的聚合到达率为 $\lambda = \frac{P}{B t_w}$；而单一共享缓存行的串行服务速率上限为 $\mu = \frac{1}{t_s}$。一旦满足：

$$P \cdot t_s > B \cdot t_w \iff B < B_{\text{sat}} = \frac{P \cdot t_s}{t_w}$$

请求到达率超过服务率（$\lambda > \mu$），队列立刻发生排队雪崩：核心耗费在自旋等待和 MESI 缓存行争抢上的时间压倒实际计算时间，继续增加核心数反而令总耗时不降反升（Negative Scaling）。

</div>

#### （3）「长杆」任务、LPT 调度与 Graham 列表调度界

如果任务耗时呈现重尾分布（例如 Slide 14 中前 15 个任务短小、第 16 个任务极其漫长），仅仅调小固定块大小可能无济于事——尤其当那个长任务本身具有串行依赖而不可再分时。

![图 2（Slide 14）：16 个待调度任务的执行耗时分布——前 15 个任务短小，最右侧第 16 个任务为超长「长杆」；若共享工作队列按从左到右顺序分发，将在末尾引发严重的尾部负载不均](/assets/images/07_progperf1_s14.png)

面对「长杆（Long Pole）」任务，Slides 15–16 给出两种解法：
1. **继续细分任务**：试图把长杆切碎，但可能抬高同步开销，且若长任务本质串行则根本无法切分。
2. **智能调度——长任务优先（LPT, Longest Processing Time First）**：只要对任务耗时存在一定先验排序信息，优先派发最长任务，让执行长任务的线程少领几个小任务，其余线程用大量短任务自然填满并行时间窗，彻底消除末尾空转「毛刺（Slop）」。

Ronald Graham 的经典调度理论为这两种行为给出了精确的最坏近似比界（设最优静态调度耗时为 $T_{\text{opt}}$）：
- **任意顺序贪心列表调度（List Scheduling，普通 FIFO 队列）**：
  $$T_{\text{LS}} \le \left(2 - \frac{1}{P}\right) T_{\text{opt}}$$
  Slide 14–15 把最长任务放在队尾正是逼近 $2\times$ 劣化上界的对抗构造。
- **长任务优先调度（LPT，Slide 16）**：预先按耗时降序排列后再动态分发，最坏上界严格收紧至：
  $$T_{\text{LPT}} \le \left(\frac{4}{3} - \frac{1}{3P}\right) T_{\text{opt}}$$
- **递减块自调度（Guided Self-Scheduling, OpenMP `schedule(guided)`）**：若未知各迭代耗时但已知剩余迭代数 $R$，每次分发的块大小为 $B_k = \max\big(B_{\min}, \lceil R / (c P) \rceil\big)$（常取 $c = 2$）——前期派发大块狠降同步次数，后期自动缩小块尺寸填平尾部锯齿。

---

### 2. 从集中式队列到分布式任务图与工作窃取

要彻底击碎集中式队列 $\rho^* \propto P$ 的扩展性天花板，必须把单点争用的全局队列打散为**每工作线程一个本地队列（Distributed Work Queues，Slides 17–18）**：
- **常规快路径**：线程只从**自己的队列**压入新任务、弹出待执行任务，完全不与其他核通信。
- **空闲慢路径**：仅当自身队列变空时，才主动向其他忙碌线程的队列发起**工作窃取（Work Stealing）**。

这种架构带来双重红利：其一，昂贵的跨核同步只在「即将空闲、必须挽救负载不均」时按需触发，而非每次取任务都买单；其二，线程默认优先消化自己刚创建的子任务，天然契合**生产者-消费者缓存局部性（Producer-Consumer Locality）**。

Slide 18 同时点明了分布式工作窃取的四大核心工程挑战：
1. **向谁窃取（Victim Selection）**？如何避免维护全局负载表带来的新中心瓶颈？（答案见下文：纯随机挑选受害者即可获得理论上界！）
2. **窃取多少（Steal Granularity）**？每次偷 1 个顶层大任务还是偷走对方队列的一半？
3. **全局终止检测（Termination Detection）**？在没有全局队列的情况下，如何精确判定所有线程都已空闲且再无在途窃取或新派生任务？
4. **本地快路径与跨核互斥的兼顾**：如何让本地线程几乎零同步开销地读写自己队列，同时保证远程窃贼并发访问的线程安全？（答案见下文 Chase-Lev 无锁双端队列。）

此外，Slide 19 提醒我们：**任务队列中的工作未必彼此独立**。现代任务运行时（如 OpenMP `depend`、Taskflow、StarPU）允许程序员提交带显式前驱依赖的任务：

```cpp
// Slide 19：带显式依赖关系的任务图提交接口
foo_handle = enqueue_task(foo);             // foo 无前置依赖，直接进入就绪态
bar_handle = enqueue_task(bar, foo_handle); // bar 依赖 foo_handle，仅当 foo 完成后才可调度
```

底层调度器通常为每个任务维护一个原子**未满足依赖计数**（In-Degree Counter）及后继列表；当 `foo` 执行完毕时，原子递减所有后继的依赖计数，计数归零者立刻被推入当前工作线程的本地就绪队列，从而将任意有向无环图（DAG）无缝嫁接到工作窃取引擎上。

---

### 3. Fork-Join 并行抽象、线程池与延续窃取的空间上界

#### （1）三大并行编程模式与分治算法

Slides 22–24 梳理了并行程序中最常见的三种表达范式：
- **数据并行（Data Parallelism）**：对大批数据执行相同操作，如 OpenMP `#pragma omp parallel for`、CUDA `foo<<<numBlocks, threadsPerBlock>>>`、ISPC `foreach` / `launch` 或高阶函数 `map`。
- **显式线程管理（Explicit Threads）**：按硬件核数手动调用 `pthread_create` 与 `pthread_join`，显式绑定并发度。
- **分治与 Fork-Join 并行**：面对快速排序（Quicksort）、树遍历、自适应积分或矩阵 Strassen 乘法等动态递归算法，每次 `partition` 都会在运行期裂变出两个完全独立的子问题，且左右区间大小并不对称，数据并行与静态线程绑定均难以自然表达：

![图 3（Slide 24）：分治算法快速排序代码与递归任务依赖树——partition 完成后左右两个子区间的递归排序彼此独立，形成动态展开的二叉树状依赖关系](/assets/images/07_progperf1_s24.png)

#### （2）Cilk Plus 语义：抽象与实现的严格解耦

课程采用源自 MIT、已被 GCC/ICC 纳入标准的 **Cilk Plus** 剖析 Fork-Join 机制（Slides 25–28），其核心仅有两个原语：
- **`cilk_spawn foo(args);`**（Fork）：派生新逻辑控制流执行 `foo`，调用者**可以**（而非必须）与 `foo` 异步并发执行后续代码。
- **`cilk_sync;`**（Join）：阻塞等待当前函数内所有已派生的子调用全部完成。每个包含 `cilk_spawn` 的函数末尾都有一条**隐式 `cilk_sync`**——保证函数返回时其子树工作已全部结清。

Slide 27 强调了极其重要的系统抽象原则：**`cilk_spawn` 只向运行时暴露「潜在并行度（Potential Parallelism）」，绝不规定任务何时执行或绑定到哪颗核心；而 `cilk_sync` 则构成了不可逾越的调度偏序约束**。

同时注意 Slide 26 揭示的编码细节：当需要并发执行 `foo()` 和 `bar()` 时，应当写：

```cpp
// 推荐写法（Slide 26 左）：仅 1 次 spawn，当前线程直接执行 bar()
cilk_spawn foo();
bar();
cilk_sync;

// 次优写法（Slide 26 中）：并行度完全相同，但多付出 1 次 spawn 栈帧与调度开销
cilk_spawn foo();
cilk_spawn bar();
cilk_sync;
```

将此模式与粗粒度截断（`PARALLEL_CUTOFF`）结合，便得到 Slide 28 的工业级并行快速排序（注：原幻灯片代码第 7 行 `last` 为笔误，应与形参 `end` 保持一致）：

```cpp
// Slide 28：带粒度截断的 Cilk Plus 并行快速排序（已修正形参名 end）
void quick_sort(int* begin, int* end) {
    if (begin >= end - PARALLEL_CUTOFF) {
        std::sort(begin, end); // 子问题足够小时退化为串行排序，避免 spawn 开销反噬收益
    } else {
        int* middle = partition(begin, end);
        cilk_spawn quick_sort(begin, middle); // 派生左半区间
        quick_sort(middle + 1, end);          // 当前线程直接执行右半区间（省去一次 spawn）
        // 函数末尾存在隐式 cilk_sync
    }
}
```

![图 4（Slide 28）：Cilk Plus 并行快速排序实现与 Fork-Join DAG——当子区间规模小于 PARALLEL_CUTOFF 时直接切换串行 std::sort，避免细粒度派生开销超过并行收益](/assets/images/07_progperf1_s28.png)

#### （3）Work ($T_1$)、Span ($T_\infty$) 与并行松弛度

对任意 Fork-Join 计算 DAG，存在三个底层性能不变量（详见 [L09 并行性能量化分析](../09_p_analysis/)）：
- **总工作量（Work, $T_1$）**：单核串行执行所有 DAG 节点的总耗时，给出**工作量下界** $T_P \ge T_1 / P$。
- **关键路径长度（Span / Depth, $T_\infty$）**：DAG 中最长有向依赖路径的耗时，即拥有无限处理器时的最短耗时，给出**关键路径下界** $T_P \ge T_\infty$。
- **平均并行度（Parallelism）与并行松弛度（Parallel Slack，Slide 29）**：

$$\text{Parallelism} = \frac{T_1}{T_\infty}, \qquad \text{Parallel Slack} = \frac{T_1 / T_\infty}{P}$$

Slide 29 给出了黄金经验准则：工程中通常希望 **Parallel Slack $\approx 8$**（即暴露的独立并行度约为硬件核心数的 8 倍）。松弛度过小会导致动态调度缺乏腾挪余地、尾部不均凸显；松弛度过大则意味着任务切分过碎，调度管理开销反噬收益。

#### （4）为何不能用 `pthread_create` 实现 `cilk_spawn`？工作线程池架构

Slide 30–31 否决了最朴素的翻译方案——每次 `cilk_spawn` 调用 `pthread_create`、每次 `cilk_sync` 调用 `pthread_join`。这种做法会立刻引发四重灾难：
1. **重量级派生**：内核态线程创建与栈分配耗费数微秒至数十微秒，比轻量级函数调用慢 3–4 个数量级；
2. **线程超额订阅（Oversubscription）**：活跃 OS 线程数远超物理核数，引发操作系统频繁抢占与上下文切换；
3. **缓存抖动与工作集膨胀**：成千上万并发线程同时展开不同子树，各自维护 MB 级调用栈，瞬间冲垮 L1/L2/L3 缓存与 TLB。

因此，Cilk Plus、ISPC、TBB 等现代运行时无一例外采用**固定规模工作线程池（Worker Thread Pool，Slide 31）**：通常惰性初始化（在首次 spawn 时创建），线程总数严格等于机器的**硬件执行上下文数**（例如四核开启超线程的笔记本上创建恰好 8 个工作线程），每个工作线程运行简单的事件循环 `while (work_exists()) { work = get_new_work(); work.run(); }`。

#### （5）延续窃取（Continuation Stealing）vs. 子任务窃取（Child Stealing）

遇到 `cilk_spawn foo(); bar(); cilk_sync;` 时，当前线程面临一个决定整个运行时成败的岔路口（Slides 32–41）：应当先执行子任务 `foo()` 并把**延续**（Continuation，即调用函数的剩余部分 `bar()`）放入队列等待被偷，还是先继续执行 `bar()` 并把子任务 `foo()` 放入队列？

以 `for (int i = 0; i < N; i++) cilk_spawn foo(i); cilk_sync;` 为试金石，二者的内存与缓存行为天壤之别：

```text
代码：for (int i = 0; i < N; i++) { cilk_spawn foo(i); } cilk_sync;

[策略 A：子任务窃取 (Child Stealing / Help-First) —— 广度优先 BFS]
  Thread 0 持续留在循环体中，把全部 N 个子任务一股脑塞进队列后才开始干活：
  Thread 0 Deque: [ foo(0) | foo(1) | foo(2) | ... | foo(N-1) ]   <-- 队列空间 O(N) 爆炸！
  • 若 N = 10^7，瞬间消耗数百 MB 内存并彻底击穿 L3 缓存
  • 即使无任何窃取发生，执行顺序也与去掉 cilk_spawn 的串行程序完全不同

[策略 B：延续窃取 (Continuation Stealing / Work-First) —— 深度优先 DFS]
  Thread 0 立即执行 foo(0)，仅向队列压入 1 个代表「剩余迭代 i=1..N-1」的延续：
  Thread 0 正在执行: foo(0)      │ Thread 0 Deque: [ cont(i=1..N-1) ]  <-- 队列深度恒为 O(1)！

  若此时空闲的 Thread 1 窃取走 cont(i=1..N-1)：
  Thread 0 正在执行: foo(0)      │ Thread 1 正在执行: foo(1)
  Thread 0 Deque:   [ 空 ]       │ Thread 1 Deque:   [ cont(i=2..N-1) ]
  • 若无窃取发生，执行顺序与去掉 cilk_spawn 的单线程串行程序严格一致！
```

**核心定理（Busy-Leaves 空间上界定理，Slide 41）**：设程序在单线程串行深度优先执行时所需的最大调用栈空间为 $S_1$。在拥有 $P$ 个工作线程的**延续窃取**调度器下，任意时刻整个系统占用的总栈与队列存储空间 $S_P$ 严格满足：

$$S_P \le P \cdot S_1$$

**核心直觉证明**：每当一个空闲线程窃取某个父栈帧的延续，它本质上是在串行 DFS 调用树上启动了一条新的活跃根到叶路径；而在本地推进时，该线程始终与串行程序一样按深度优先顺序向下调用，因此单条活跃分支的栈深绝不会超过串行最大栈深 $S_1$。系统中最多只有 $P$ 个工作线程并发推进，故任意时刻所有活跃及挂在队列上的未完成调用链均可被至多 $P$ 条深度不超过 $S_1$ 的路径覆盖，总内存开销严格锁死在 $P \cdot S_1$ 以内。相比之下，子任务窃取的广度优先展开可同时堆积 $\Theta(N)$ 个悬空任务，完全不存在与 $S_1$ 挂钩的空间保证。

---

### 4. 双端队列不对称架构与 Chase-Lev 无锁并发剖析

以 Slide 42–45 的 200 元素快速排序为例：当 Thread 0 沿左侧深度优先递归到 `0-25` 时，它的工作队列自顶向下依次沉淀了不同递归深度的延续：`[Top] cont: 101-200 | cont: 51-100 | cont: 26-50 [Bottom]`。此时空闲的 Thread 1 和 Thread 2 应该偷哪一端？

答案是把每核工作队列实现为**双端队列（Deque）**：**本地拥有者（Owner）从尾部（Bottom）按 LIFO 压栈弹栈，远程窃贼（Thief）随机挑选受害者并从头部（Top）按 FIFO 窃取**。这种不对称设计一举斩获三重体系结构红利（Slide 45）：

| 设计维度 | Owner 端（Bottom / Tail，LIFO） | Thief 端（Top / Head，FIFO） |
| :--- | :--- | :--- |
| **任务粒度与摊销** | 优先消化调用树最深层的**最小子区间**（如 `26-50`），无跨核开销 | 永远偷走调用树最浅层的**最大子区间**（如 `101-200`），将一次昂贵的跨核窃取均摊到随后庞大的本地递归子树中 |
| **L1/L2 缓存局部性** | 与 Run-Child-First 完美耦合：刚切分完的相邻数据仍在当前核 L1D 缓存的 Modified/Exclusive 热态 | 偷走的顶层大区间尚未被 Owner 深入触碰，极大降低核间缓存行乒乓（Cache Line Ping-Pong） |
| **硬件同步争用隔离** | 只要队列长度 $> 1$，Owner 仅操作 `bottom`，与远端 Thief 互不踩踏，**常规路径零 CAS** | 仅多个 Thief 之间竞争 `top`（通过一次原子 CAS 决胜），且 `top` 与 `bottom` 物理隔离在不同 64B 缓存行 |

#### Chase-Lev 无锁双端队列的微架构内存布局与 C++11 实现

工业级运行时（Cilk、TBB、Rayon、Go）普遍采用 **Chase & Lev (SPAA 2005)** 环形数组无锁双端队列及 **Le 等人 (PPoPP 2013)** 针对弱内存模型修正的 C++11 内存序版本。其硬件缓存行布局如下：

```text
================================================================================
              Chase-Lev 无锁双端队列 (Lock-Free Deque) 硬件内存布局
================================================================================

  [Cache Line 0: 64 Bytes，独立对齐避免 False Sharing]
  +--------------------------------------------------------------------------+
  |  alignas(64) std::atomic<int64_t> top;   // 单调递增，仅由 CAS 更新        |
  +--------------------------------------------------------------------------+
                                      │ (仅当队列剩最后 1 项 top == bottom-1 时
                                      │  Owner 与 Thief 在此发生唯一 CAS 决胜)
                                      ▼
  [环形任务数组 buffer（容量 C = 2^k，下标按 idx & (C - 1) 位掩码取模）]
  +-------+-------+-----------------+-----------------+-----------------+------+
  |  ...  |  空   |  cont: 101-200  |  cont: 51-100   |  cont: 26-50    |  空  |
  +-------+-------+-----------------+-----------------+-----------------+------+
                     ▲                                                   ▲
                     │                                                   │
                top (Head)                                         bottom (Tail)
          [Thief FIFO 窃取端]                                  [Owner LIFO 操作端]
          1. acquire 读 top                                    push: 写 buffer[b%C], release 增 bottom
          2. seq_cst 全屏障                                    pop : 减 bottom -> seq_cst 全屏障 (MFENCE)
          3. acquire 读 bottom                                       读 top; 若 t < b 直接成功(零 CAS!)
          4. 若 t < b: 读任务并 CAS(top, t->t+1)                     若 t == b 则 CAS(top, t->t+1) 决胜
                                                                         │
  [Cache Line 1: 64 Bytes，独立对齐避免 False Sharing]                    │
  +--------------------------------------------------------------------------+
  |  alignas(64) std::atomic<int64_t> bottom; // 仅由 Owner 单线程写入         |
  +--------------------------------------------------------------------------+
```

```cpp
// Chase-Lev 无锁双端队列核心通路（C++11 内存序精确标注，省略动态扩容逻辑）
struct ChaseLevDeque {
    alignas(64) std::atomic<int64_t> top{0};     // Thief 竞争端，独占 64B 缓存行
    alignas(64) std::atomic<int64_t> bottom{0};  // Owner 独占写端，独占 64B 缓存行
    Task* buffer[CAPACITY];                      // CAPACITY 为 2 的幂

    // 仅由 Owner 调用：无锁、无 CAS、无 StoreLoad 全屏障！
    void push_bottom(Task* task) {
        int64_t b = bottom.load(std::memory_order_relaxed);
        buffer[b & (CAPACITY - 1)] = task;
        // release 保证任务指针写入在更新 bottom 前对远程 Thief 可见
        bottom.store(b + 1, std::memory_order_release);
    }

    // 仅由 Owner 调用：绝大多数弹出走零 CAS 快路径！
    Task* pop_bottom() {
        int64_t b = bottom.load(std::memory_order_relaxed) - 1;
        bottom.store(b, std::memory_order_relaxed);
        // 关键 StoreLoad 全屏障（x86 上对应 MFENCE / LOCK 操作）：
        // 严禁下方 top.load 越过私有 Store Buffer 重排到上方 bottom.store 之前！
        std::atomic_thread_fence(std::memory_order_seq_cst);
        int64_t t = top.load(std::memory_order_relaxed);

        if (t <= b) {
            Task* task = buffer[b & (CAPACITY - 1)];
            if (t == b) {
                // 仅剩最后 1 项：与可能并发的 Thief 通过单次 CAS 决出唯一归属
                if (!top.compare_exchange_strong(
                        t, t + 1, std::memory_order_seq_cst, std::memory_order_relaxed)) {
                    task = nullptr; // 被 Thief 抢先偷走
                }
                bottom.store(b + 1, std::memory_order_relaxed); // 恢复空队列 top == bottom
            }
            return task;
        } else {
            bottom.store(b + 1, std::memory_order_relaxed); // 队列已空 (t > b)，回滚 bottom
            return nullptr;
        }
    }

    // 由任意空闲 Thief 并发调用
    Task* steal_top() {
        int64_t t = top.load(std::memory_order_acquire);
        // 保证先观察 top 再观察 bottom，防止旧 top 配新 bottom 引发虚假非空
        std::atomic_thread_fence(std::memory_order_seq_cst);
        int64_t b = bottom.load(std::memory_order_acquire);

        if (t < b) {
            Task* task = buffer[t & (CAPACITY - 1)];
            if (!top.compare_exchange_strong(
                    t, t + 1, std::memory_order_seq_cst, std::memory_order_relaxed)) {
                return ABORT_RETRY; // CAS 冲突，需重试或切换受害者
            }
            return task;
        }
        return nullptr;
    }
};
```

<div class="callout" markdown="1">

**微架构硬核警示：缓存行隔离与 StoreLoad 屏障的生死线**

1. **为什么 `top` 和 `bottom` 必须强制 `alignas(64)` 分离**？如果两者落在同一条 64 字节缓存行内，每当空闲 Thief 读取或 CAS 更新 `top`，MESI 协议就会把 Owner 核中该缓存行从 `Modified` 降级为 `Shared` 或直接 `Invalid`，导致 Owner 每一次本地 `push_bottom()` 都爆发伪共享写缺失（False Sharing，详见 [L08](../08_progperf2/) 与 [L10](../10_cachecoherence/)），彻底毁掉分布式队列的局部性收益。
2. **为什么即使在强序 x86-64 TSO 上也不能删掉 `pop_bottom()` 的 `seq_cst` 屏障**？x86 TSO 允许后续对不同地址的读操作越过本核私有 Store Buffer 中尚未刷入 L1 缓存的写操作（Store-Load Reordering，见 [L20](../20_consistency/)）。删去该屏障后，Owner 可能读到旧 `top` 从而绕过 CAS 直接领走任务，同时 Thief 读到旧 `bottom` 并成功 CAS 偷走同一任务，酿成致命的**双重执行**（Double Execution）事故（详见文末思考题 3 的逐周期构造）。

</div>

---

### 5. 随机工作窃取期望时间界严格证明：$\mathbb{E}[T_P] = T_1 / P + O(T_\infty)$

为什么空闲核心既不查询全局负载表、也不与其他核心协商，仅仅**纯随机挑选一个受害者尝试窃取**（Slide 45），就能在数学上逼近最优加速比？下面基于 **Blumofe & Leiserson (JACM 1999)** 与 **Arora, Blumofe & Plaxton (SPAA 1998)** 的经典势能分析，分五步给出清晰完整的证明。

#### 第一步：全局处理器周期的精确计账

将任意 Fork-Join DAG 拆分为单位执行步的节点（每个节点耗时 1 拍）。在每一个离散时间步中，$P$ 个处理器各自要么执行一个就绪节点（计为 1 次**工作步**），要么因本地队列为空而随机挑选另一处理器发起一次窃取（无论成功或失败，计为 1 次**窃取尝试步**）。

记总执行步数为 $T_P$，全过程累计发生的窃取尝试总数为 $S$。由于每个 DAG 节点恰好执行一次，全部工作步总数严格等于 $T_1$。按总处理器时钟周期守恒：

$$P \cdot T_P = T_1 + S \implies T_P = \frac{T_1}{P} + \frac{S}{P}$$

由此可见，证明 $\mathbb{E}[T_P] = \frac{T_1}{P} + O(T_\infty)$ 完全等价于证明：**全过程期望总窃取尝试次数满足 $\mathbb{E}[S] = O(P \cdot T_\infty)$**。

#### 第二步：双端队列深度的严格单调不变量

为 DAG 中每个节点 $u$ 定义**深度（Depth）** $d(u)$：根节点 $d(r) = 0$，任意有向边 $(u, v)$ 满足 $d(v) = \max_{(u,v)\in E}(d(u) + 1)$，因此所有节点均满足 $0 \le d(u) \le T_\infty$。

在「延续窃取 + Owner 底部 LIFO + Thief 顶部 FIFO」规则下，数学归纳法保证了每条非空队列 $q$ 均满足**深度严格单调性**：设线程 $q$ 正在执行的节点为 $u_{\text{exec}}$，队列从顶部（Top）到底部（Bottom）依次存放就绪节点 $v_1, v_2, \dots, v_k$，则恒有：

$$d(v_1) < d(v_2) < \dots < d(v_k) \le d(u_{\text{exec}})$$

换言之，**每条队列中深度最浅（距离终点潜在关键路径最长）的节点 $v_1$ 永远暴露在最顶端（Top）**，只要发生窃取就会第一时间被推上处理器。

#### 第三步：构造指数势能函数 $\Phi$ 与单步衰减

赋予每个节点 $u$ 一个随剩余深度指数放大的权重：

$$w(u) = 3^{2(T_\infty - d(u))}$$

设任意时刻正在各核执行的节点集合为 $A$，驻留在各双端队列中的就绪节点集合为 $D$，定义全局系统势能：

$$\Phi = \sum_{u \in A} w(u) + \sum_{v \in D} w(v) = \Phi_A + \Phi_D$$

- **边界值**：初始仅根节点在运行，$\Phi_0 = w(r) = 3^{2 T_\infty}$；全部完工时 $\Phi_{\text{final}} = 0$；只要尚未完工，最小非零节点势能至少为 $3^0 = 1$。
- **单步严格单调下降**：任意正在执行的节点 $u \in A$ 完成一步后，至多激活 2 个深度为 $d(u) + 1$ 的后继节点（Fork 产生 child 与 continuation），其势能净变化为：
  $$\Delta \Phi = 2 \cdot 3^{2(T_\infty - d(u) - 1)} - 3^{2(T_\infty - d(u))} = \left(\frac{2}{9} - 1\right) w(u) = -\frac{7}{9} w(u) < 0$$
  每推进一次计算，势能严格缩减，绝不反弹。

#### 第四步：每轮 $P$ 次随机窃取的常数因子衰减引理

将全过程的窃取尝试按时间先后划分为连续**轮次（Rounds）**，每轮恰好包含 $P$ 次独立随机窃取尝试（严格论文中可取 $3P$ 次以简化冲突处理）：

- **情形 1（$\Phi_A \ge \frac{1}{4}\Phi$，主要势能已在核心上执行）**：只需推进 1 步，全部 $u \in A$ 完成执行，势能立刻至少削减 $\frac{7}{9}\Phi_A \ge \frac{7}{36}\Phi$。
- **情形 2（$\Phi_D > \frac{3}{4}\Phi$，主要势能滞留在各队列中）**：
  - 由第二步的深度严格递增性 $d(v_1) < d(v_2) < \dots < d(v_k)$，每经过一层深度，节点权重至少衰减为原来的 $\frac{1}{3^2} = \frac{1}{9}$。因此任意非空队列 $q$ 中，**所有非顶部节点的权重总和**严格受限于顶部节点 $v_1$ 的 $\frac{1}{8}$：
    $$\sum_{j=2}^{k} w(v_j) \le w(v_1) \sum_{j=1}^{\infty} \frac{1}{9^j} = \frac{1}{8} w(v_1)$$
    这意味着：**仅靠每条队列最顶端的 1 个元素，就独占了全部队列势能 $\Phi_D$ 的至少 $\frac{8}{9}$！**
  - 在一轮共 $P$ 次独立随机挑选受害者的尝试中，任意指定非空队列 $q$ **至少被抽中一次**的概率满足：
    $$\Pr[\text{队列 } q \text{ 被抽中}] = 1 - \left(1 - \frac{1}{P}\right)^P \ge 1 - \frac{1}{e} \approx 63.2\%$$
  - 一旦被抽中，其顶部节点 $v_1$ 立刻移出队列并在下一拍执行，释放 $\frac{7}{9} w(v_1)$ 的势能。对所有非空队列求和取期望，无论处于情形 1 还是情形 2，每经过一轮 $O(P)$ 次窃取尝试，全局势能均按固定常数因子 $\beta \in (0, 1)$ 几何衰减：

$$\mathbb{E}[\Phi_{k+1} \mid \Phi_k] \le (1 - \beta) \Phi_k$$

#### 第五步：汇总轮数，同时锁定时间界与通信界

由迭代期望，经过 $R$ 轮后：

$$\mathbb{E}[\Phi_R] \le (1 - \beta)^R \cdot 3^{2 T_\infty}$$

因为尚未完工时必有 $\Phi \ge 1$，由 Markov 不等式 $\Pr[\Phi_R \ge 1] \le \mathbb{E}[\Phi_R]$，只要轮数达到 $R = \Theta(T_\infty)$（取足够大常数使 $(1-\beta)^R \cdot 3^{2 T_\infty} < 1/2$），系统即以高概率（乃至指数级尾概率）归零完工。因此总期望轮数 $\mathbb{E}[R] = O(T_\infty)$，对应总期望窃取次数：

$$\mathbb{E}[S] = O(P \cdot T_\infty)$$

代回第一步计账等式 $T_P = \frac{T_1}{P} + \frac{S}{P}$，最终证毕：

$$\mathbb{E}[T_P] = \frac{T_1}{P} + O(T_\infty)$$

<div class="callout" markdown="1">

**定理背后的三大系统级洞察**

1. **跨核通信量同步封顶**：由于只有窃取尝试才触发跨核总线/目录通信，证明免费附带了一个强推论——随机工作窃取的总跨核通信次数期望仅为 $O(P \cdot T_\infty)$，**与程序总计算量 $T_1$ 完全无关**！
2. **并行松弛度的数学实质**：将上界改写为 $\mathbb{E}[T_P] = \frac{T_1}{P}\left(1 + \frac{c}{\text{Slack}}\right)$，立刻明白为何 Slide 29 强调 $\text{Slack} = \frac{T_1 / T_\infty}{P} \ge 8$——只要松弛度足够大，调度与窃取项便相对计算项消失，线性加速比成为数学必然。
3. **顶部 FIFO 窃取不可替代**：第四步的 $\frac{8}{9}$ 势能集中度完全依赖于「顶部永远放最浅节点 $v_1$」。若改成从底部或随机下标窃取，关键路径节点被压在队列深处，指数衰减引理彻底坍塌。

</div>

---

### 6. 边界条件与典型工程误区（Pitfalls）

真实工程实践中，以下五类边界错误最容易让精心设计的调度器性能崩盘——其中前两类直接对应课件源码中的经典陷阱与笔误：

1. **在延续窃取调度器下编写线性 `for` 派生循环（Slide 46 核心陷阱）**
   - 写法 `for (int i = 0; i < N; i++) cilk_spawn foo(i);` 在延续窃取下会形成一条长度为 $N$ 的**串行派生链**：迭代 $i$ 的延续必须等迭代 $i - 1$ 执行完循环头才能暴露。关键路径长度退化为 $T_\infty = \Theta(N \cdot t_{\text{spawn}})$，在大核数机器上导致绝大多数核心长期饿死。
   - **正道**：改写为二分分治 `recursive_for`（亦即 `cilk_for` 编译器底层展开方式），使任务生成树高度从 $N$ 指数级坍缩至 $\lceil \log_2(N / G) \rceil$，只需 $\log_2 P$ 轮窃取即可瞬间填满全部核心。

2. **课件源码勘误：`recursive_for` 死循环 Bug（Slide 46）与快排变量名笔误（Slides 24/28）**
   - Slide 46 右侧代码第 3 行原文写作 `int mid = (end - start) / 2;`——**漏加了左端点基址 `start`**！当 `start > 0`（如进入右半区间 `[512, 1024)`）时，算出 `mid = 256 < start`，随即把 `start` 倒退回 `256`，直接酿成**无限死循环与重复计算**。正确写法必须为 `int mid = start + (end - start) / 2;`（同时防止 `(start + end) / 2` 的整型溢出）。
   - 此外，Slides 24 与 28 的快排示例函数签名为 `(int* begin, int* end)`，但递归调用右半区误写为 `quick_sort(middle+1, last);`，实测编写时应修正为 `end`。

3. **忽视 `PARALLEL_CUTOFF` 导致任务粒度坍塌**
   - 分治递归如果一直 `cilk_spawn` 到叶节点（例如快排对 2 个元素做 spawn），单次任务帧封装与入队开销将远超实际比较交换耗时，不仅拉高总工作量 $T_1$，还可能令并行版比单线程 `std::sort` 更慢。工程上应保证叶节点耗时远高于单次 spawn 开销（通常控制在微秒级以上）。

4. **对所有分支无脑 `cilk_spawn`（Slide 26 隐性开销）**
   - 对 $k$ 个并发子调用只需执行 $k - 1$ 次 `cilk_spawn`，最后一个直接由当前线程常规调用即可。多余的一次 spawn 不会增加任何并行度，却平白多付一次延续入队与同步检查代价。

5. **混淆「无锁」与「免屏障 / 免缓存对齐」**
   - 见 Chase-Lev 剖析：不加 `alignas(64)` 会触发 `top`/`bottom` 伪共享；误信 x86 TSO 强内存模型而省略 `pop_bottom()` 的 StoreLoad 屏障会导致任务双重执行与运行时崩溃。

---

## 互动实验与自测思考题

### 动手微基准实验：实测粒度拐点 $B^*$ 与分治加速比

建议在本地多核 Linux/macOS 机器上用 30 行 C++ + OpenMP 代码亲手验证本讲的两条核心定量曲线（使用非均匀负载如素数检测或曼德博集合 `mandelbrot`）：

1. **扫描集中式队列的 U 型耗时曲线**：保持 $N = 10^6$ 与核数 $P$ 不变，用 `schedule(dynamic, B)` 依次扫描 $B \in \{1, 2, 4, 8, 16, 64, 256, 1024, 4096, 16384\}$，记录总墙钟时间并对照 `perf stat -e cache-misses,cycles,instructions`。你将亲眼看到：
   - 当 $B < B_{\text{sat}}$ 时，耗时急剧飙升且 IPC 暴跌（共享计数器进入吞吐饱和雪崩区）；
   - 在 $B \approx B^*$ 附近出现清晰谷底；
   - 当 $B \gg B^*$ 时，尾部负载不均重新抬头，耗时再次攀升。
2. **对比调度策略光谱**：在相同负载下对比 `schedule(static)`、`schedule(dynamic, B*)`、`schedule(guided)` 与分治 `#pragma omp task`（OpenMP 工作窃取实现），验证静态分块在非均匀负载下的拖尾损失，以及分治任务树如何以极低同步次数同时赢得均衡与局部性。

---

### 深度自测思考题

<details class="problem-details">
<summary>思考题 1：集中式动态队列最优块大小 $B^*$ 与吞吐饱和临界点 $B_{\text{sat}}$ 的完整量化诊断</summary>
<div class="details-body" markdown="1">

**题目背景**：
某并行程序需要对 $N = 10^6$ 个独立元素执行计算，运行在 $P = 32$ 核共享内存服务器上。实测单元素平均计算耗时 $t_w = 200\,\text{ns}$；采用单一共享原子计数器（`fetch_add(B)`）分发任务块时，由于 32 核高争用引发 MESI 缓存行跨核迁移，单次串行同步服务延迟 $t_s = 120\,\text{ns}$。

**问题**：
1. 取最坏尾部不均系数 $\alpha = 1$，求最小化 $T_{\text{imbalance}} + T_{\text{sync}}$ 的理论最优块大小 $B^*$，并计算此时的最小额外开销占理想并行时间 $T_{\text{ideal}}$ 的百分比。
2. 计算该共享原子计数器发生**吞吐饱和崩溃**的临界块大小 $B_{\text{sat}}$。若程序员沿用 Slide 12 的 `GRANULARITY = 10`，系统处于什么状态？加速比天花板会被锁死在多少？
3. 若改为分布式工作窃取（配合二分分治派生，叶粒度 $G = 64$），从同步次数复杂度角度解释瓶颈如何被彻底消除。

**参考解答与推导**：

1. **最优块大小 $B^*$ 与相对开销占比**：
   代入解析解 $B^* = \sqrt{\frac{N t_s}{\alpha t_w}}$（$N = 10^6, t_s = 120\,\text{ns}, t_w = 200\,\text{ns}, \alpha = 1$）：
   $$B^* = \sqrt{\frac{10^6 \times 120}{1 \times 200}} = \sqrt{6 \times 10^5} \approx 774.6 \approx 775\text{ 个元素}$$
   此时最小总额外开销为：
   $$T_{\text{overhead}}(B^*) = 2\sqrt{\alpha N t_w t_s} = 2\sqrt{10^6 \times 200 \times 120}\,\text{ns} \approx 309{,}839\,\text{ns} \approx 0.31\,\text{ms}$$
   （可交叉验算：同步开销 $\frac{10^6}{775} \times 120\,\text{ns} \approx 0.155\,\text{ms}$，尾部最坏不均开销 $775 \times 200\,\text{ns} = 0.155\,\text{ms}$，两项在极值点严格相等！）
   理想 32 核并行时间为：
   $$T_{\text{ideal}} = \frac{N t_w}{P} = \frac{10^6 \times 200\,\text{ns}}{32} = 6.25\,\text{ms}$$
   故最优相对开销比为：
   $$\rho^* = \frac{0.31\,\text{ms}}{6.25\,\text{ms}} \approx 4.96\%$$

2. **吞吐饱和临界点与 `GRANULARITY = 10` 诊断**：
   由排队饱和判据 $P \cdot t_s > B \cdot t_w$，得临界块大小：
   $$B_{\text{sat}} = \frac{P \cdot t_s}{t_w} = \frac{32 \times 120}{200} = 19.2$$
   当取 `GRANULARITY = 10`（$< 19.2$）时，共享原子计数器**彻底陷入吞吐饱和雪崩**：
   - 总块数 $M = 10^6 / 10 = 10^5$；
   - 仅让 $10^5$ 次 `fetch_add` 串行通过该单一缓存行就至少耗时 $T_{\text{sync}} = 10^5 \times 120\,\text{ns} = 12\,\text{ms}$；
   - 单核串行总时间 $T_1 = 200\,\text{ms}$，而 32 核墙钟时间下界已被同步瓶颈硬锁死在 $12\,\text{ms}$，**最大可能加速比不超过 $200 / 12 \approx 16.7\times$**（不到 32 核理论值的一半），超过 15 颗物理核全程空转在缓存行争抢上。

3. **分布式工作窃取的降维打击**：
   改用二分分治的工作窃取后，任务树高度仅 $\log_2(10^6 / 64) \approx 14$ 层，全过程跨核同步（窃取）次数从集中式队列随问题规模线性膨胀的 $\Theta(N / B)$ 骤降至 $O(P \log(N/G))$（仅数百次级别）。绝大多数执行时间里 32 核各自独立扫描本地连续子区间，完全不触碰全局共享缓存行。

</div>
</details>

<details class="problem-details">
<summary>思考题 2：线性 `for` 派生 vs. 二分分治 `recursive_for` 的 DAG 关键路径剖析与 Slide 46 Bug 修复</summary>
<div class="details-body" markdown="1">

**题目背景**：
考察 Slide 46 给出的两段 Cilk Plus 等价循环并行化代码，设 $N = 2^{20}$，单次 `foo(i)` 耗时 $1\,\mu\text{s}$，单次本地 `cilk_spawn` 开销 $50\,\text{ns}$，分治截断阈值 `GRANULARITY = 64`。

**问题**：
1. 指出 Slide 46 右侧 `recursive_for` 原始代码中的严重逻辑 Bug，并写出修复后的正确代码。
2. 在 Cilk 延续窃取调度器下，分别计算左侧线性循环与修复后右侧分治版本的总工作量 $T_1$、关键路径长度 $T_\infty$ 以及平均并行度 $T_1 / T_\infty$。
3. 在一台 64 核服务器上，为什么左侧线性版本几乎不可能跑满 64 核？

**参考解答与推导**：

1. **Slide 46 代码 Bug 诊断与修复**：
   原幻灯片代码写作 `int mid = (end - start) / 2;`。当第一次迭代把 `start` 推进至 `512`（区间 `[512, 1024)`）时，第二轮算出的 `mid = (1024 - 512) / 2 = 256 < start`，随后的 `cilk_spawn recursive_for(512, 256)` 逻辑错乱且 `start = 256` 令区间倒退，直接造成**死循环与重复执行**。正确实现必须加上基址 `start`（同时避免 `(start + end) / 2` 溢出）：

   ```cpp
   void recursive_for(int start, int end) {
       while (end - start > GRANULARITY) {
           int mid = start + (end - start) / 2;
           cilk_spawn recursive_for(start, mid);
           start = mid;
       }
       for (int i = start; i < end; i++) {
           foo(i);
       }
   }
   ```

2. **$T_1$、$T_\infty$ 与平均并行度定量对照**：
   - **总工作量 $T_1$**：
     - 两版本执行 `foo(i)` 的纯计算总耗时均为 $2^{20} \times 1\,\mu\text{s} \approx 1.049\,\text{s}$。
     - 左侧线性版执行 $2^{20}$ 次 `cilk_spawn`，引入额外派生开销 $2^{20} \times 50\,\text{ns} \approx 52.4\,\text{ms}$（占总计算约 $5\%$），总 $T_1^{\text{linear}} \approx 1.101\,\text{s}$。
     - 右侧分治版仅在叶节点以上内部节点派生，总派生次数仅 $2^{20}/64 - 1 = 16{,}383$ 次，总派生开销仅 $0.82\,\text{ms}$（$< 0.08\%$），总 $T_1^{\text{div}} \approx 1.050\,\text{s}$。
   - **关键路径长度 $T_\infty$**：
     - **左侧线性版**：每次循环迭代 $i$ 的派生都严格依赖迭代 $i - 1$ 推进循环变量并释放新延续，形成长度 $N$ 的串行派生链：
       $$T_\infty^{\text{linear}} \approx N \cdot t_{\text{spawn}} + t_{\text{foo}} = 2^{20} \times 50\,\text{ns} + 1\,\mu\text{s} \approx 52.4\,\text{ms}$$
       平均并行度上限被腰斩至：
       $$\frac{T_1^{\text{linear}}}{T_\infty^{\text{linear}}} \approx \frac{1101\,\text{ms}}{52.4\,\text{ms}} \approx 21$$
     - **右侧分治版**：递归二叉树深度仅为 $\log_2(2^{20}/64) = 14$ 层，叶节点串行执行 64 次 `foo`：
       $$T_\infty^{\text{div}} \approx 14 \cdot t_{\text{spawn}} + 64 \cdot t_{\text{foo}} = 0.7\,\mu\text{s} + 64\,\mu\text{s} = 64.7\,\mu\text{s}$$
       平均并行度高达：
       $$\frac{T_1^{\text{div}}}{T_\infty^{\text{div}}} \approx \frac{1.050\,\text{s}}{64.7\,\mu\text{s}} \approx 16{,}229$$

3. **64 核扩展性诊断**：
   左侧线性版的理论最大并行度仅约 21，远低于 64 核（且真实跨核窃取延迟 $t_{\text{steal}}$ 高达数百纳秒，还会把串行派生链的每一步继续拉长，使有效并行度跌至个位数），大量核心全程处于饥饿空转。相反，右侧分治版的并行松弛度高达 $16{,}229 / 64 \approx 254 \gg 8$，仅需 $\log_2 64 = 6$ 轮窃取便在几十微秒内瞬间打满全部 64 核。

</div>
</details>

<details class="problem-details">
<summary>思考题 3：Chase-Lev 双端队列省略 StoreLoad 屏障导致的 x86-64 TSO 任务双重执行证明</summary>
<div class="details-body" markdown="1">

**题目背景**：
在 Chase-Lev 无锁双端队列中，设初始状态队列含 2 个任务：`top = 5`，`bottom = 7`，`buffer[5] = Y`，`buffer[6] = X`。此时 Owner（Core 0）调用 `pop_bottom()` 弹出 `X`，而 Thief（Core 1）并发连续执行两次 `steal_top()`。假设程序员误以为「x86 TSO 内存模型足够强」，删掉了 `pop_bottom()` 中 `bottom.store(b)` 与 `top.load()` 之间的 `std::atomic_thread_fence(std::memory_order_seq_cst)`（对应 x86 `MFENCE`）。

**问题**：
1. 逐步追踪 Core 0 与 Core 1 的私有 Store Buffer 行为，构造一个合法的 x86-64 TSO 执行交错，证明任务 `X` 会被同时执行两次。
2. 严密说明插入 `MFENCE` 后如何通过全序关系彻底阻断这一竞态。

**参考解答与推导**：

1. **合法的 x86-64 TSO 双重执行时序构造**：
   x86-64 TSO 允许同一核心上**后续对不同地址的 Load 越过本核私有 Store Buffer 中尚未刷入 L1 缓存的 Store 提前执行**（Store-Load Reordering）。初始全局缓存一致状态：`top = 5, bottom = 7, buffer[5] = Y, buffer[6] = X`。

   | 周期阶段 | Core 0（Owner：`pop_bottom()`） | Core 1（Thief：连续两次 `steal_top()`） | 全局可见内存与 Store Buffer 状态 |
   | :--- | :--- | :--- | :--- |
   | **T1** | 计算 `b = 6`，执行 `bottom.store(6)` | 准备发起窃取 | `bottom = 6` **滞留在 Core 0 私有 Store Buffer**；全局缓存仍可见 `bottom = 7, top = 5` |
   | **T2** | **Store-Load 重排**：`top.load()` 越过 Store Buffer 直接读缓存得 `t = 5` | — | Core 0 判定 `t < b`（`5 < 6`），**跳过 CAS 走零开销快路径**，直接取出 `buffer[6] = X`！ |
   | **T3** | Core 0 已开始执行任务 `X`（Store Buffer 尚未刷出） | **第 1 次 `steal_top()`**：读 `top = 5`、读 `bottom = 7`；`5 < 7` 成立，`CAS(top, 5 -> 6)` 成功 | 全局更新为 `top = 6, bottom = 7`；Core 1 合法偷走 `Y` |
   | **T4** | Core 0 仍在执行任务 `X` | **第 2 次 `steal_top()`**：读 `top = 6`、读 `bottom = 7`（Core 0 写仍未刷出）；`6 < 7` 成立，读 `buffer[6] = X` 且 `CAS(top, 6 -> 7)` **成功**！ | 全局更新为 `top = 7, bottom = 7`；Core 1 同样合法领走并开始执行 `X`！ |

   **后果**：同一任务 `X` 被 Core 0（零 CAS 快路径）和 Core 1（`CAS(top, 6 -> 7)`）同时执行两次，在 Cilk/TBB 中直接引发数据竞争、栈帧双重释放（Double-Free）或静默计算损坏。

2. **`MFENCE`（`seq_cst` 全屏障）的阻断证明**：
   在 `bottom.store(6)` 与 `top.load()` 之间插入 `MFENCE` 后，Core 0 在执行 `top.load()` 前必须**排空私有 Store Buffer**，使 `bottom = 6` 全局可见。按全局顺序分类讨论 Core 1 第 2 次 `steal_top()` 的 `bottom.load()` 与该 `MFENCE` 的先后次序：
   - **情况 A（Core 1 的 `bottom.load()` 晚于 `MFENCE`）**：Core 1 必然读到 `bottom <= 6`，面对 `top = 6` 判定 `t < b` 为假，立即返回空，绝不触碰 `buffer[6]`。
   - **情况 B（Core 1 的 `bottom.load()` 早于 `MFENCE` 且成功 `CAS(top, 6 -> 7)`）**：由于 `steal_top()` 先通过 `seq_cst` 与原子 CAS 推进 `top`，Core 0 在 `MFENCE` 之后的 `top.load()` 必然观察到 `top >= 6`（`t == 6` 或 `t == 7`），**绝对不会误入 `t < b` 的零 CAS 快路径**——若见 `t == 6`，两核通过 `CAS(top, 6 -> 7)` 互斥决胜仅一人胜出；若见 `t == 7`（`t > b`），Core 0 识别队列已空，回滚 `bottom` 并安全返回 `nullptr`。

   这正是 Chase-Lev 队列借助 **Dekker 对称互斥**（Owner 写 `bottom` $\to$ `MFENCE` $\to$ 读 `top`；Thief 读/CAS `top` $\to$ `MFENCE` $\to$ 读 `bottom`）保证线性一致性的底层本质。

</div>
</details>

<details class="problem-details">
<summary>思考题 4：反向破坏性推演——若把 Thief 改为「队尾 LIFO 窃取」或「随机下标窃取」，系统为何瞬间崩溃？</summary>
<div class="details-body" markdown="1">

**题目背景**：
某工程师在实现自定义工作窃取调度器时，觉得「既然双端队列维护头尾两个指针还要防伪共享太麻烦」，干脆把每核队列简化成普通单端栈（Owner 和 Thief 都在栈顶 `bottom` 做 LIFO 操作），或者允许 Thief 直接在队列 `[top, bottom)` 中随机挑一个下标窃取。

**问题**：
结合本讲的 Chase-Lev 硬件机制、L1/L2 缓存局部性以及 Blumofe-Leiserson 势能证明，从以下三个维度严格剖析这种「简化」为何会彻底摧毁系统性能：
1. **同步争用与硬件一致性维度**；
2. **任务粒度摊销与缓存局部性维度**；
3. **随机工作窃取期望时间界 $\mathbb{E}[T_P] = T_1/P + O(T_\infty)$ 的数学证明维度**。

**参考解答与推导**：

1. **同步争用维度（丧失零 CAS 快路径与缓存行隔离）**：
   - 改为单端栈后，Owner 的每一次 `push`/`pop` 都必须与并发 Thief 争抢同一个指针 `bottom`，本地路径被迫退化为每次操作都执行昂贵的 `LOCK CMPXCHG`（甚至全局自旋锁），且 `bottom` 所在缓存行在核心间持续乒乓失效，分布式队列退化为「分片锁竞争」。

2. **粒度摊销与缓存局部性维度（偷小留大 + 撕碎热缓存）**：
   - 在分治递归树中，靠近栈底（Bottom）的任务是**最深、最小**的子问题（如快排中的 `26-50`），且其所在内存区域刚刚被 Owner 的 `partition` 写热，正驻留在 Owner 的 L1D 缓存中。
   - 若 Thief 从队尾偷走最小子任务：一方面，刚偷完几微秒就执行结束，立刻再次发起跨核窃取，窃取频率暴增几个数量级，跨核通信开销无法摊销；另一方面，Thief 强行把 Owner 正在热用的缓存行拽到自己核心，引发剧烈的跨核缓存失效与伪共享。

3. **势能证明维度（$O(T_\infty)$ 理论保证彻底瓦解）**：
   - 回顾势能分析第四步的核心不等式：由于深度严格单调 $d(v_1) < d(v_2) < \dots < d(v_k)$，权重 $w(u) = 3^{2(T_\infty - d(u))}$ 呈公比 $\le 1/9$ 的指数衰减，**队列全部势能的至少 $\frac{8}{9}$ 高度浓缩在最顶端的唯一元素 $v_1$ 上**。
   - 一旦改为从队尾（最深节点 $v_k$）或随机位置窃取：在深度为 $k$ 的栈中，最浅的关键路径节点 $v_1$ 被深埋在栈底无人触及（或被选中的概率从 $1$ 暴跌至 $1/k$），每轮 $P$ 次窃取只能切掉权重微乎其微的叶节点碎片，常数因子衰减引理 $\mathbb{E}[\Phi_{k+1} \mid \Phi_k] \le (1-\beta)\Phi_k$ 彻底失效，系统甚至可能在长达 $\Theta(T_1)$ 级别的窃取风暴中都无法释放关键路径上的顶层大子树。

</div>
</details>
