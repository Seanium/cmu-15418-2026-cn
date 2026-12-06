本讲（原课件编号 Lecture 8: Performance Optimization Part 1: Work Distribution and Scheduling，CMU 15-418/15-618 Fall 2026）系统探讨并行程序性能优化的第一核心维度：**工作分配与任务调度**。围绕“负载均衡、通信缩减、调度开销控制”三者间的根本权衡，本讲依次剖析静态、半静态与动态分配策略、集中式与分布式任务队列的粒度设计，以及以 Cilk Plus 为代表的 Fork-Join 并行编程模型与局部性感知的工作窃取（Work Stealing）运行时实现。

## 高性能并行编程的核心权衡与工程准则

优化并行程序的性能是一个迭代演进的过程，需要反复打磨并行化流程中**分解（decomposition）**、**分配（assignment）**与**编排（orchestration）**三个阶段的设计决策。这一过程面临三个彼此制约的核心目标：

1. **负载均衡（Balance workload）**：将计算工作均衡地分布到所有可用的执行资源上，避免处理器空转。
2. **降低通信开销（Reduce communication）**：减少线程或处理器之间的数据交换与同步等待，避免流水线与执行单元停顿（stalls）。
3. **控制额外开销（Reduce extra work / overhead）**：尽量减少为了暴露更多并行度、管理任务分配、或削减通信而引入的附加计算与管理成本。

这三个目标往往存在内在冲突（例如，切分出更细粒度的任务有助于负载均衡，却会增加任务管理与通信同步开销），本讲将展开这一丰富的优化技术空间。

> **工程准则 #1（TIP #1）**：永远先实现最简单的方案，再通过实际性能测量来判断是否需要进一步优化。
>
> **“我的方案具有良好的可扩展性（My solution scales）”** 的真实含义是：你的代码能够扩展到实际需求所需的规模。如果你预期程序只会运行在核心数较少的机器上，那么实现一套能够生成并调度成百上千个独立任务块的复杂架构可能是完全不必要的过度设计。

## 负载均衡与 Amdahl 定律的约束

在理想情况下，并行程序执行期间**所有处理器都应当持续处于计算状态**——它们同时开始并行计算，并在同一时刻完成各自承担的工作份额。

回顾 **Amdahl 定律（Amdahl's Law）**：哪怕只有极小比例的负载不均衡，也会显著压低并行程序所能达到的最大加速比。以一个 4 处理器（`P1`、`P2`、`P3`、`P4`）的执行场景为例：

- 假设 `P4` 承担的工作量比 `P1`、`P2`、`P3` 多出 20%，则 `P4` 的完成时间也相应延长 20%。
- 在 `P1`–`P3` 已经完成任务而进入空等的时间窗口内，整个系统仅有 `P4` 在独自工作；这意味着并行程序总运行时间中约有 **20%** 退化为串行执行。
- 折算到整个程序的总工作量中，这段位于串行拖尾段的工作仅占总工作量的约 **5%**（即 Amdahl 定律公式中的串行比例 $S \approx 0.05$），却已经对整体加速比构成了实质性制约。

## 静态分配与“半静态”分配

### 静态分配（Static Assignment）

在**静态分配**模式下，工作到线程的映射关系是预先确定的。需要注意的是，“静态”并不意味着必须在编译期写死——分配算法完全可以依赖运行时参数（例如输入数据规模、可用线程数等），只要在计算开始前一次性确定映射即可。

回顾前序课程中的 2D 网格求解器（Grid Solver）案例：为每个工作线程（worker）分配相等数量的网格单元，我们曾讨论过两种典型的静态映射方式：
- **分块划分（Blocked）**：将连续的网格区域整块分配给单个线程；
- **交错划分（Interleaved）**：将网格行或元素按轮转方式交错分配给各线程。

静态分配具备显著的工程优势：**实现简单，运行时开销几乎为零**（在网格求解器中，实现工作分配的额外开销仅仅是极少量的数组下标索引算术运算）。

那么，静态分配适用于哪些场景？核心前提是**每项工作的计算代价（执行时间）以及总工作量均可预测**，从而允许程序员提前规划出均衡的分配方案：

1. **代价完全一致的可预测工作负载**：最简单的情形是预先已知所有任务具有相同的执行代价。例如，共有 12 个等代价任务且运行在 4 个处理器上，静态分配方案就是直接为每个处理器指派 3 个任务，四者同时结束。
2. **代价不等但预先可知，或具有已知统计规律的工作负载**：即便不同任务的耗时并不相同，只要各任务的代价预先可知，就可以通过合理组合分配使各处理器的总负载趋于一致；或者已知任务执行时间的统计特性（例如各任务在期望意义上具有相同的平均代价），大数定律同样能保证静态划分的良好均衡。

![图 1（Slide 7）：任务代价不等但预先可知时的静态分配——四个处理器 P1 至 P4 各自静态分配了长度不等的 4 个任务（深蓝色竖条），通过合理组合使各处理器总执行时间（浅蓝色背景块）基本齐平](/assets/images/07_progperf1_s07.png)

### “半静态”分配（Semi-Static Assignment）

当任务的计算代价并非全程恒定，但在**近期未来（near-term future）内可预测**时，可以采用“半静态”分配策略。其核心思想在于：**近期的历史行为是近期未来的良好预测器**。

应用程序会周期性地对自身执行情况进行性能剖析（profiling），并据此重新调整工作分配；而在相邻两次重调整之间的时间窗口内，分配方案保持“静态”不变。两个典型应用案例如下：

- **自适应网格（Adaptive Mesh）**：在计算流体力学等模拟中，随着物体运动或物体表面流场的变化，计算网格会动态细化或粗化（不同区域的计算密度随之改变），但这种演化过程相对缓慢。系统只需定期重划分网格（将不同子网格重新分配给对应处理器），即可在极低的重分配成本下维持负载均衡。（图示参考来源：`http://typhon.sourceforge.net/spip/spip.php?article22`）
- **粒子模拟（Particle Simulation）**：随着模拟时间推进，粒子在空间中不断移动，导致原先划分的空间区域内粒子数逐渐失衡。系统周期性地按新位置重新分布粒子；若粒子运动速度较慢，则无需频繁执行重分布操作。

## 动态分配、工作队列与任务粒度权衡

### 动态分配（Dynamic Assignment）

当单个任务的执行时间不可预测，或者待执行的任务总数在运行前无法确定时，程序必须在**运行时动态决定工作分配**，以维持良好的负载均衡。

以数组元素的**素性检测（primality testing）**为例：不同整数判断是否为素数所需的计算量差异极大且难以提前预估。下面对比其串行实现与基于共享地址空间 SPMD（Single Program, Multiple Data）模型的动态并行实现：

```cpp
// Sequential program (independent loop iterations)
int N = 1024;
int* x = new int[N];
bool* prime = new bool[N];

// initialize elements of x here

for (int i=0; i<N; i++)
{
    // unknown execution time
    is_prime[i] = test_primality(x[i]);
}
```

```cpp
// Parallel program (SPMD execution by multiple threads, shared address space model)
int N = 1024;
// assume allocations are only executed by 1 thread
int* x = new int[N];
bool* is_prime = new bool[N];

// initialize elements of x here

LOCK counter_lock;
int counter = 0;    // shared variable

while (1) {
    int i;
    lock(counter_lock);
    i = counter++;
    unlock(counter_lock);

    if (i >= N)
        break;
    is_prime[i] = test_primality(x[i]);
}
```

> **实现注记**：上述临界区中的 `lock(counter_lock); i = counter++; unlock(counter_lock);` 仅用于原子获取并递增共享索引，在实际工程中可以直接替换为硬件原子操作 `atomic_incr(counter);`。（注：原幻灯片左侧串行代码中数组声明为 `prime`、循环内写为 `is_prime`，此处忠实保留原代码并提示读者二者指代同一结果数组。）

### 基于共享工作队列的动态分配

将上述共享计数器抽象推广，便得到通用的**共享工作队列（Shared Work Queue）**动态调度模型：

- **共享工作队列**：维护一个由待完成子问题（又称“任务 / tasks”或“工作 / work”）组成的全局列表（此处先假设各任务彼此独立）。
- **工作线程（Worker threads，`T1`–`T4`）**：空闲时从共享工作队列中拉取（pull）任务执行；当计算过程中派生出新的子问题时，再将新任务推入（push）该共享队列。

### 任务粒度（Granularity）的构成与权衡

回到动态素性检测程序，考察将“1 个数组元素”定义为“1 个任务”的**细粒度划分（Fine granularity partitioning）**版本：

```cpp
const int N = 1024;
// assume allocations are only executed by 1 thread
float* x = new float[N];
bool* prime = new bool[N];

// initialize elements of x here

LOCK counter_lock;
int counter = 0;

while (1) {
    int i;
    lock(counter_lock);
    i = counter++;
    unlock(counter_lock);

    if (i >= N)
        break;
    is_prime[i] = test_primality(x[i]);
}
```

这一实现存在什么潜在性能问题？
- **优势**：由于划分出大量小任务（1 个任务 = 1 个元素），动态分配极易获得良好的负载均衡。
- **隐患**：可能引入高昂的**同步开销（临界区串行化）**。所有线程每次领取任务都必须串行通过 `counter_lock` 保护的临界区。这部分临界区耗时在原始串行程序中根本不存在，且属于严格的串行执行——根据 Amdahl 定律，它将直接压缩可扩展性。
- **是否真的构成问题？** 取决于**临界区耗时（Time in critical section）**与**单个任务执行耗时（Time in task 0）**的相对比例。如果单次 `test_primality` 极其耗时，那么极短的加锁开销可忽略不计；反之若单任务耗时很短，锁争用就会主导总执行时间。

为了降低同步开销，可以**增大任务粒度（Increasing task granularity）**——例如将每 10 个元素打包为 1 个任务块（**粗粒度划分，Coarse granularity partitioning**）：

```cpp
const int N = 1024;
const int GRANULARITY = 10;
// assume allocations are only executed by 1 thread
float* x = new float[N];
bool* prime = new bool[N];

// initialize elements of x here

LOCK counter_lock;
int counter = 0;

while (1) {
    int i;
    lock(counter_lock);
    i = counter;
    counter += GRANULARITY;
    unlock(counter_lock);

    if (i >= N)
        break;
    int end = min(i + GRANULARITY, N);
    for (int j=i; j<end; j++)
        is_prime[j] = test_primality(x[j]);
}
```

在粗粒度划分（1 个任务 = 10 个元素）下：
- 临界区的进入次数减少为原来的 $1/10$，同步开销显著下降，单个任务时间相对临界区时间大幅拉长；
- 但同时，过大的任务块会导致尾部无法细密拼齐，从而引发**负载不均衡**问题。

**选择任务规模的核心原则**：
- 希望任务数量**远多于处理器数量**（更多的小任务有利于通过动态分配实现负载均衡）——这一需求驱动**小粒度任务**。
- 希望任务数量**尽可能少**，以最小化任务分配与同步管理的开销——这一需求驱动**大粒度任务**。
- **理想的任务粒度取决于诸多因素**。这再次印证了本课程的一贯主题：**必须深入了解你的工作负载特征，以及你的目标硬件机器特性**。

## 更智能的任务调度与分布式任务队列

### 优先调度长任务（Smarter Task Scheduling）

仅仅使用共享工作队列进行动态分配，仍可能遭遇严重的尾部负载不均衡。考虑以下包含 16 个任务的队列场景：前 15 个任务耗时较短，而第 16 个任务（最右侧）耗时极长。

![图 2（Slide 14）：16 个待调度任务的执行时间分布——前 15 个任务耗时较短，第 16 个任务（最右侧）耗时极长；若共享工作队列按从左到右顺序分发将引发严重尾部不均](/assets/images/07_progperf1_s14.png)

如果动态调度器按从左到右的顺序将这些任务分发给 4 个处理器（`P1`–`P4`），会发生什么？
- 当第 16 个超长任务在最后才被某个处理器领走时，其余三个处理器很快处理完各自的短任务并进入空闲等待，整个程序被这根“**长杆（long pole）**”严重拖慢。

针对此类不均衡问题，存在两种思路：
1. **进一步细化任务划分**：将工作拆分为数量更多、体积更小的任务，期望将最长的“长杆”相对整体执行时间缩短。但这种做法可能推高同步开销，而且在某些算法中长任务本身可能是**本质串行（fundamentally sequential）**的，根本无法拆分。
2. **更智能的调度顺序——优先调度长任务（Schedule long tasks first）**：
   - 优先派发耗时最长的任务，可以大幅削减计算末尾的空闲拖尾（“slop”）。
   - 承担长任务的线程虽然最终完成的任务个数较少，但总工作量与其他执行多个短任务的线程基本持平，4 个处理器几乎同时完成计算。
   - **前提条件**：需要具备一定关于工作负载的先验知识（任务代价具备一定程度的可预测性）。

### 利用分布式任务队列降低同步开销

集中式共享队列的根本瓶颈在于：**所有工作线程都必须在同一个共享队列上同步竞争**。为了消除这一全局争用点，可以将单一共享队列替换为**一组分布式工作队列（Distributed Set of Queues）**（通常为每个工作线程配备一个专属本地队列）：

- **常规操作**：每个工作线程（`T1`–`T4`）从**自己的本地工作队列**拉取任务，并将新产生的子问题推入**自己的本地工作队列**。
- **工作窃取（Work Stealing）**：仅当某个线程的本地工作队列变空时，它才向其他线程的工作队列**窃取（STEAL）**任务。

分布式工作队列具备两大关键优势：
1. **将昂贵的同步与通信推迟至必要时刻**：高开销的跨线程同步与通信仅在发生窃取时才会触发，而非像集中式队列那样每次领取任务都必须加锁同步；窃取只在维护负载均衡所必需时才会发生。
2. **显著增强数据局部性（Locality）**：在常见情况下，线程处理的就是它自己刚刚创建的任务，天然享有极佳的**生产者-消费者局部性（producer-consumer locality）**。

然而，分布式队列也引入了四个核心实现挑战：
- **向谁窃取（Who to steal from）**？
- **一次窃取多少（How much to steal）**？
- **如何检测整个程序何时终止（How to detect program termination）**？
- **如何在保证多线程并发互斥的前提下，使本地队列的访问极其迅速**？

### 支持显式依赖的任务队列

任务队列中的各项工作并不一定要求彼此完全独立。现代任务管理系统允许工作线程在提交新任务时附带**显式依赖关系（application-specified dependencies）**，由任务调度器负责依赖追踪——在某项任务的所有前置依赖全部完成之前，调度器不会将其从队列移出并派发给工作线程：

```cpp
foo_handle = enqueue_task(foo);              // enqueue task foo (independent of all prior tasks)
bar_handle = enqueue_task(bar, foo_handle);  // enqueue task bar, cannot run until foo is complete
```

### 工作分配阶段小结

- **核心挑战**：实现良好的负载均衡——让所有处理器始终处于忙碌状态（避免硬件资源闲置），同时将调度方案自身的成本控制在极低水平（最小化调度/分配逻辑的计算开销，并最小化同步开销）。
- **静态分配 vs 动态分配**：二者并非非黑即白的二选一，而是一个**连续的设计光谱（continuum of choices）**。工程实践中应尽可能充分利用关于工作负载的先验知识来削减负载不均衡以及任务管理/同步成本（在完全知晓一切信息的极限情形下，退化为纯静态分配）。
- 本部分所讨论的技术贯穿并行程序设计的**分解、分配与编排**全流程。

## Fork-Join 并行编程模式与 Cilk Plus

### 常见并行编程模式回顾

在深入 Fork-Join 调度之前，先回顾两类已接触过的并行编程范式：

1. **数据并行（Data Parallelism）**：对大量数据元素执行相同的操作序列：

```cpp
// openMP parallel for
#pragma omp parallel for
for (int i=0; i<N; i++) {
    B[i] = foo(A[i]);
}

// CUDA bulk launch
foo<<<numBlocks, threadsPerBlock>>>(A, B);

// ISPC foreach
foreach (i=0 ... N) {
    B[i] = foo(A[i]);
}

// ISPC bulk task launch
launch[numTasks] myFooTask(A, B);

// using higher-order function 'map'
map(foo, A, B);
```

2. **基于线程的显式并行管理（Explicit Management with Threads）**：按硬件执行单元数量（或期望并发度）显式创建并回收线程（以 C 语言的 Pthreads 为例）：

```cpp
struct thread_args {
    float* A;
    float* B;
};

int thread_id[MAX_THREADS];
thread_args args;
args.A = A;
args.B = B;

for (int i=0; i<num_cores; i++) {
    pthread_create(&thread_id[i], NULL, myFunctionFoo, &args);
}
for (int i=0; i<num_cores; i++) {
    pthread_join(&thread_id[i]);
}
```

### 分治算法与快速排序

再考察经典的**分治算法（Divide-and-Conquer Algorithms）**，以快速排序（Quick Sort）为例：

```cpp
// sort elements from 'begin' up to (but not including) 'end'
void quick_sort(int* begin, int* end) {
    if (begin >= end-1)
        return;
    else {
        // choose partition key and partition elements
        // by key, return position of key as `middle`
        int* middle = partition(begin, end);
        quick_sort(begin, middle);
        quick_sort(middle+1, last);
    }
}
```

> **代码注记**：原幻灯片中右侧递归调用的参数写为 `last`（语义上即函数参数 `end`），且图 3 红框标注示意的是 `partition` 完成之后产生的两个相互独立的递归子区间排序工作。

![图 3（Slide 24）：分治算法快速排序代码与递归任务依赖树——partition 完成后左右两个子区间的递归排序彼此独立，构成二叉树状的任务依赖图](/assets/images/07_progperf1_s24.png)

### Fork-Join 模式与 Cilk Plus 原语

**Fork-Join 模式**是表达分治算法中固有独立并发工作的最自然方式。本讲代码示例采用 **Cilk Plus**——一种最初由 MIT 研发、现已成为开放标准（集成于 GCC、Intel ICC 等编译器）的 C++ 语言扩展。它仅引入两个核心关键字：

- **`cilk_spawn foo(args);`**（即 **fork**，创建一个新的逻辑控制流）：
  - **语义**：调用 `foo`，但与普通函数调用不同，调用者（caller）无需等待 `foo` 返回，可以与 `foo` 的执行**异步并发**地继续向下执行。
- **`cilk_sync;`**（即 **join**，汇合等待）：
  - **语义**：阻塞直至当前函数内所有已派生的 `cilk_spawn` 调用全部完成（与所有派生子调用“同步汇合”）。
  - **隐式规则**：任何包含 `cilk_spawn` 的函数在返回前都会自动包含一个**隐式 `cilk_sync`**。这意味着，一旦某个 Cilk 函数返回，与该函数关联的所有派生工作必定已全部完成。

观察以下三个基础 Cilk Plus 示例：

```cpp
// 示例 1：foo() and bar() may run in parallel
cilk_spawn foo();
bar();
cilk_sync;

// 示例 2：foo() and bar() may run in parallel
cilk_spawn foo();
cilk_spawn bar();
cilk_sync;

// 示例 3：foo, bar, fizz, buzz, may run in parallel
cilk_spawn foo();
cilk_spawn bar();
cilk_spawn fizz();
buzz();
cilk_sync;
```

对比示例 1 与示例 2：两者暴露出的独立并行工作量完全相同（都是 `foo()` 与 `bar()` 两路并发），但示例 2 多了一次 `cilk_spawn`，因此可能带来更高的运行时调度开销（最佳实践是保留最后一个子任务由当前线程直接调用，如示例 1 和示例 3 中的 `bar()`、`buzz()`）。

**抽象与实现的边界**：
- `cilk_spawn` 这一抽象**并不规定**派生任务何时执行、也不规定由哪个物理线程执行——它仅向系统声明“该调用可以与调用者（以及调用者派生的其他调用）并发执行”。
- 而 `cilk_sync` 则构成了**对调度的显式约束**：在 `cilk_sync` 返回之前，所有此前派生的调用都必须执行完毕。

### Cilk Plus 并行快速排序与并行松弛度

利用 `cilk_spawn`，并行化快速排序极为简洁：

```cpp
void quick_sort(int* begin, int* end) {
    if (begin >= end - PARALLEL_CUTOFF)
        std::sort(begin, end);
    else {
        int* middle = partition(begin, end);
        cilk_spawn quick_sort(begin, middle);
        quick_sort(middle+1, last);
    }
}
```

当子区间规模小于阈值 `PARALLEL_CUTOFF` 时，直接退化为串行 `std::sort(begin, end)`——因为问题规模足够小时，派生任务的运行时开销将超过并行化可能带来的收益。函数末尾的隐式 `cilk_sync` 自动保证了左右子区间均排序完成后才会返回上级调用。

![图 4（Slide 28）：Cilk Plus 并行快速排序实现及其 Fork-Join 有向无环图（DAG）——当子区间规模小于 PARALLEL_CUTOFF 时直接退化为串行 std::sort 以避免 spawn 开销大于并行收益](/assets/images/07_progperf1_s28.png)

**编写高效 Fork-Join 程序的经验法则**：
- 核心思想：通过 `cilk_spawn` 向运行时系统充分暴露独立工作（潜在并行度）。
- 独立工作量至少应不低于机器的并行执行能力（例如，程序派生的并发任务数至少应不小于处理器核心数）。
- 为了让调度器能够将工作均衡地分配到所有核心，需要暴露**多于机器并行执行能力的独立工作**。定义**并行松弛度（parallel slack）**为“独立工作量与机器并行执行能力之比”（工程实践中，**约为 8** 通常是一个良好的经验比值）。
- 但独立工作也不可暴露过多，否则任务粒度过细（松弛度过高）会引入沉重的细粒度任务管理开销。

## Fork-Join 运行时调度与工作窃取实现

### 为何不能为每次 Spawn 创建 OS 线程？

设想一个最朴素的 Fork-Join 调度器：每遇到一次 `cilk_spawn` 就调用 `pthread_create` 创建一个操作系统线程，再将 `cilk_sync` 翻译为对应的 `pthread_join`。这种方案存在四大致命性能缺陷：

1. **极其沉重的派生开销（Heavyweight spawn operation）**：OS 线程创建涉及内核态切换与栈内存分配，开销远超普通函数调用。
2. **并发活跃线程数远超物理核心数**：分治递归极易瞬间生成成千上万个线程。
3. **剧烈的上下文切换开销（Context switching overhead）**：操作系统被迫在大量就绪线程间频繁抢占切换。
4. **过大的工作集与糟糕的缓存局部性（Larger working set, less cache locality）**：海量线程同时推进各自的栈帧与数据访问，冲刷共享缓存。

### 固定规模的工作线程池（Pool of Worker Threads）

Cilk Plus 运行时采用固定大小的**工作线程池（Pool of worker threads）**：
- 逻辑上可以认为所有工作线程在应用程序启动时即已创建完毕（注：实际运行时如 Cilk Plus 与 ISPC 通常采用懒加载策略，在首次执行 `cilk_spawn` 或任务派发时才初始化工作线程池）。
- 工作线程的数量**精确等于机器的硬件执行上下文数**（例如，在配备超线程技术的四核笔记本电脑上，线程池恰好包含 `Thread 0` 至 `Thread 7` 共 8 个工作线程）。

每个工作线程都循环执行如下调度骨架：

```cpp
while (work_exists()) {
    work = get_new_work();
    work.run();
}
```

### 延续窃取 vs 子任务窃取

考虑下面这段基本代码，从 `foo()` 被派生的那一刻起考察执行流：

```cpp
cilk_spawn foo();
bar();
cilk_sync;
```

此时程序分裂为两个逻辑部分：
- **派生子任务（spawned child）**：`foo()`；
- **延续（continuation）**：调用函数中 `cilk_spawn` 之后的剩余部分，即 `bar(); cilk_sync;`。

先看**串行实现基线**：线程 0 按常规函数调用先执行 `foo()`，其延续 `bar()` 隐式保存在传统线程调用栈（返回地址与栈帧）中；待 `foo()` 返回后再继续执行 `bar()`。但在多核环境下，若线程 0 正在执行 `foo()` 时线程 1 处于空闲状态，线程 1 却无法帮忙执行 `bar()`，导致硬件算力浪费。

为此，运行时为每个工作线程维护一个**每线程工作队列（Per-thread work queue）**来存放待执行的“可窃取工作”：
1. **入队与执行**：线程 0 遇到 `cilk_spawn foo()` 时，将延续 `bar()` 放入自己的工作队列，同时立即开始执行 `foo()`。
2. **空闲探测**：当线程 1 变为空闲（即自身本地工作队列为空）时，它查看繁忙线程（线程 0）的工作队列，寻找可执行的工作。
3. **窃取迁移**：线程 1 将 `bar()` 从线程 0 的工作队列移入（窃取）自己的工作队列。
4. **并发恢复**：线程 1 立即在本地恢复执行 `bar()`，与正在执行 `foo()` 的线程 0 真正并行！

由此引出一个关键设计抉择——在遇到 `cilk_spawn` 时，当前线程应当先运行子任务还是先运行延续？

- **先运行子任务（延续窃取 / Continuation Stealing）**：当前线程立即执行子任务 `foo()`，并将**延续**放入队列供其他线程窃取。
- **先运行延续（子任务窃取 / Child Stealing）**：当前线程继续向下执行延续 `bar()`，并将**子任务**放入队列供其他线程窃取。

我们以如下循环派生代码为例，对比这两种策略在内存开销与执行序上的悬殊差异：

```cpp
for (int i=0; i<N; i++) {
    cilk_spawn foo(i);
}
cilk_sync;
```

1. **先运行延续（子任务窃取 / Child Stealing）**：
   - 调用者线程（`Thread 0`）在真正执行任何一个 `foo(i)` 之前，就会一路跑完整个循环，把 `foo(0), foo(1), ..., foo(N-1)` 全部派生并塞入自己的工作队列。
   - 这等价于对调用图进行**广度优先遍历（BFS）**，需要高达 **$O(N)$ 的队列空间**（达到最大空间开销）。
   - 即使没有任何其他线程来窃取，其实际执行顺序也与移除 `cilk_spawn` 后的串行程序大相径庭。

2. **先运行子任务（延续窃取 / Continuation Stealing）**：
   - 调用者线程遇到 `i=0` 的 `cilk_spawn foo(0)` 时，仅向工作队列放入 **1 个可窃取项**（即 `cont: i=0`，代表剩余全部迭代的延续），然后立刻执行 `foo(0)`。
   - 如果没有窃取发生，`foo(0)` 返回后线程从队列弹出该延续，推进循环至 `i=1`，再将新延续 `cont: i=1` 压入队列并执行 `foo(1)`。其执行顺序与去掉 `cilk_spawn` 后的原始串行程序**完全一致**，等价于对调用图进行**深度优先遍历（DFS）**。
   - 如果 `Thread 0` 执行 `foo(0)` 期间，空闲的 `Thread 1` 窃取了队列中的延续，则 `Thread 1` 接管循环，推进至 `i=1`，将下一延续 `cont: i=1` 放入 `Thread 1` 的队列，并立即执行 `foo(1)`。
   - **空间复杂度定理**：可以严格证明，在包含 $T$ 个工作线程的延续窃取系统中，所有工作队列的**总存储空间不超过单线程串行执行栈空间的 $T$ 倍**。

### 双端队列（Deque）与随机受害者选择

现在以 200 个元素的 Cilk Plus 并行快速排序为例，追踪“本地线程操作队列的哪一端、窃取线程又该窃取哪一端”：

```cpp
void quick_sort(int* begin, int* end) {
    if (begin >= end - PARALLEL_CUTOFF)
        std::sort(begin, end);
    else {
        int* middle = partition(begin, end);
        cilk_spawn quick_sort(begin, middle);
        quick_sort(middle+1, last);
    }
}
```

当 `Thread 0` 沿着左分支一路向下递归，开始处理最小子区间 `0-25` 时，其本地工作队列中自顶向下依次累积了三个未执行的右半区延续：
- 队列顶部（head / top）：`cont: 101-200`（最顶层分治产生的最大子问题）
- 队列中部：`cont: 51-100`
- 队列底部（tail / bottom）：`cont: 26-50`（最近一次分治产生的最小子问题）

此时，如果空闲的 `Thread 1` 和 `Thread 2` 前来窃取，应当拿走队列中的哪一项？答案是**从顶部窃取最大的子问题**！

为此，工作窃取调度器将每个工作线程的本地队列实现为一个**双端队列（Deque, Double-Ended Queue）**：
- **本地线程（Owner）**：始终从双端队列的**尾部/底部（tail / bottom）**进行推入（push）和弹出（pop）。
- **远程窃取线程（Thief）**：始终从双端队列的**头部/顶部（head / top）**进行窃取（steal）。
- 学术界与工业界已经存在高效的**无锁（lock-free）双端队列**实现。

沿着 200 元素快速排序示例继续推演：
1. `Thread 1` 从 `Thread 0` 顶部窃取 `cont: 101-200`，对其划分后处理 `101-150`，并将 `cont: 151-200` 压入自己的队列。
2. `Thread 2` 从 `Thread 0` 新的顶部窃取 `cont: 51-100`，划分后处理 `51-75`，并将 `cont: 76-100` 压入自己的队列。
3. 随着递归继续深入，`Thread 0` 处理 `0-12`（队列中保留 `cont: 26-50` 与 `cont: 13-25`），`Thread 1` 处理 `101-113`（队列保留 `cont: 151-200`、`cont: 126-150`、`cont: 114-125`），`Thread 2` 处理 `51-63`（队列保留 `cont: 76-100`、`cont: 64-75`），三个核心各自在独立的大块子数组上满载运行！

**随机选择受害者（Random Choice of Victim）与顶部窃取的三大收益**：
- 空闲线程**随机选择**一个其他线程尝试窃取。
- **从双端队列顶部窃取**同时带来三项核心优势：
  1. **降低与本地线程的竞争（Reduces contention）**：本地线程访问底部，窃取线程访问顶部，双方在队列非空且多元素时不操作同一端。
  2. **窃取调用树顶层的“大块”工作**：单次窃取的同步与通信开销，被窃取到手后长达数层的子树计算充分摊销（amortized）。
  3. **最大化缓存局部性（Maximizes locality）**：与“先运行子任务（延续窃取）”策略协同，本地线程始终在调用树的相邻局部区域内深度工作。

### 分治展开模式对工作窃取效率的决定性影响

先运行子任务（Child-first）的工作窃取调度器**预期应用程序以分治结构暴露并行性**。对比以下两段语义等价的并行循环代码：

```cpp
// 左侧：线性循环逐个派生
for (int i=0; i<N; i++) {
    cilk_spawn foo(i);
}
cilk_sync;
```

```cpp
// 右侧：分治递归二分派生
void recursive_for(int start, int end) {
    while (start <= end - GRANULARITY) {
        int mid = (end - start) / 2;
        cilk_spawn recursive_for(start, mid);
        start = mid;
    }
    for (int i=start; i<end; i++)
        foo(i);
}
recursive_for(0, N);
```

> **代码注记**：原幻灯片右侧代码中 `int mid = (end - start) / 2;` 为书写笔误，实际工程实现应为 `int mid = start + (end - start) / 2;`（此处原文保留，详见精学版边界分析）。

两者的核心差异在于**暴露并发工作的速率**：
- 左侧线性循环每次只能剥离 1 个迭代，必须串行地逐一被窃取才能生成后续任务（呈现单链式展开 `foo(0) -> foo(1) -> foo(2) -> ...`）；
- 右侧分治代码将区间不断一分为二（`(0, N/2)`、`(N/2, 3N/4)`、`(0, N/4)`、`(N/2, 7N/8)`、`(N/4, 3N/8)`……），能够**并行地生成大量独立工作**，从而以指数速率迅速填满整台多核机器的计算资源！

## 本讲核心总结

- **Fork-Join 并行**是表达分治算法中固有并行性的自然抽象（本讲以 Cilk Plus 为例，但 OpenMP 同样提供完善的 fork/join 任务原语）。
- **Cilk Plus 运行时**通过**局部性感知的工作窃取调度器（locality-aware work stealing scheduler）**高效实现了 `cilk_spawn` / `cilk_sync` 抽象：
  - 始终优先执行派生子任务，将延续放入本地双端队列供其他线程窃取（**延续窃取 / Continuation Stealing**）；
  - 本地线程从双端队列底部（LIFO）存取以兼顾栈空间上界与 L1 缓存局部性，空闲线程随机挑选受害者并从队列顶部（FIFO）窃取最大子树以摊销通信同步开销。
