本讲系统阐述并行程序设计的核心方法论——从识别程序中的并行性出发，沿着 **分解（Decomposition）、分配（Assignment）、编排（Orchestration）与硬件映射（Mapping）** 四个阶段，将串行算法转化为高效的可扩展并行程序。课程首先回顾共享地址空间、消息传递与数据并行三大编程模型及现代混合实践，随后通过海洋洋流模拟与 Barnes-Hut 星系演化两个经典科学计算案例引入并行应用特征，再结合 Amdahl 定律量化串行依赖对加速比的硬性限制，最后以完整的 **二维网格偏微分方程求解器（2D Grid Solver）** 为主线，逐一对比数据并行、共享地址空间（SPMD）与消息传递三种实现中的依赖消除（红黑着色）、互斥与规约优化、单屏障消除技巧、幽灵单元（Ghost Cells）、同步死锁修复以及非阻塞异步通信机制。

> **注**：本讲对应 CMU 15-418/15-618 Fall 2026 原始课件 `06_progbasics.pdf`（课件内页标题标注为 Lecture 7: Parallel Programming Basics，共 63 页）。课程公告（Slide 2）提示：Assignment 1 于当晚截止（可使用迟交天数），Assignment 2 于当晚发布，周五将进行约 5 分钟的 GPU / CUDA 随堂小测，且全体学生均已加入 Ed / Autolab / Gradescope 平台。

---

## 1. 并行编程模型回顾与现代混合实践

### 1.1 三大并行编程模型对比（Slide 3）

在设计并行程序之前，首先需要明确底层所依赖的并行编程抽象模型：

1. **共享地址空间（Shared Address Space）**
   - **通信方式**：通信是非结构化的，隐式蕴含在普通的内存读取（loads）和写入（stores）指令中。
   - **工程特征**：编程方式最自然直观，但也极易“搬起石头砸自己的脚（shoot yourself in the foot）”——程序可能在逻辑上完全正确，却因为隐式通信开销、缓存失效或锁竞争而性能糟糕。
2. **消息传递（Message Passing）**
   - **通信方式**：将所有线程/进程间的通信严格结构化为显式的消息发送与接收。
   - **工程特征**：写出第一个正确运行的程序通常比共享地址空间更困难；但这种强制结构化反过来往往更有助于构建出第一个**既正确又具备良好可扩展性（scalable）**的并行程序。
3. **数据并行（Data Parallel）**
   - **计算结构**：将计算组织为对一个数据集合执行大规模的 `map` 操作。
   - **通信约束**：假设存在共享地址空间用于加载输入与存储结果，但编程模型严格限制 `map` 不同迭代之间的通信（核心目标是保持各迭代的独立处理能力）。
   - **现代演化**：现代数据并行实现通常鼓励、但不再绝对强制这种无交互结构。

### 1.2 现代工程实践：混合编程模型（Slide 4）

在实际的高性能计算与数据中心集群中，**混合使用多种编程模型**已成为绝对主流：

- **节点内共享内存 + 节点间消息传递**：在集群的单个多核节点内部使用共享地址空间编程，而在不同计算节点之间使用消息传递（如 OpenMP/Pthreads + MPI）。这种模式在工业界和超算领域极为普遍：在共享内存能够高效实现的范围内（单节点内）享受其编程便利性，在跨节点等高延迟边界则强制要求显式通信。
- **类数据并行模型引入有限同步原语**：现代类数据并行（Data-parallel-ish）编程模型（如 CUDA、OpenCL）在核函数（kernel）内部支持共享内存风格的同步原语（如线程块内 `__syncthreads()` 与共享内存通信），从而允许受限形式的迭代间通信。

---

## 2. 典型并行科学计算应用案例

在展开并行化方法论之前，先观察两类典型的并行科学计算应用（Slide 5–9），它们分别代表了规则网格计算与不规则树形计算。

### 2.1 海洋洋流模拟（Slide 6–7）

- **问题离散化**：将三维海洋体积切分为若干层切片，每层切片表示为一个**二维网格（2D Grid）**；同时将海洋随时间的演化过程按固定时间步长 $\Delta t$ 进行离散化。
- **计算需求**：高精度模拟要求极小的时间步长 $\Delta t$ 与极高分辨率的二维网格（图示源自 Culler, Singh, and Gupta 经典教材）。
- **依赖关系分析（Slide 7）**：在一个时间步的海洋模拟计算图中，方框代表作用于各网格上的计算，连线表示不同网格计算之间的数据依赖关系。
  - 该应用同时存在两类并行性：**单个网格内部的并行性（数据并行）**，以及**不同网格操作之间的任务级并行性**。
  - 为了简化实现，典型实现通常仅挖掘网格内部的数据并行性。后文详述的“二维网格求解器（Grid Solver）”示例即对应海洋模拟中执行迭代松弛求解的核心环节。

### 2.2 星系演化与 Barnes-Hut 算法（Slide 8–9）

- **物理建模**：将星系表示为 $N$ 个粒子（恒星）的集合，计算每个粒子所受的万有引力。
- **复杂度演进**：
  - **朴素算法**：复杂度为 $O(N^2)$。由于引力具有无限作用范围，每个粒子都必须与其余所有 $N-1$ 个粒子计算两两引力。
  - **远场近似**：引力大小随距离平方反比迅速衰减，因此可以将远处的一团恒星整体近似为位于其质心处的单一质点（treat as single mass），以换取巨大性能提升。
  - **Barnes-Hut 算法**：通过层次化空间划分，将所有恒星间引力计算的总体复杂度降至 $O(N \lg N)$。

![Barnes-Hut 树空间划分与四叉树结构（Slide 9）：左侧展示二维空间域的递归四分划分，目标恒星（红点）与远方星团（绿框，边长 L）质心相距 D；右侧为对应的四叉树，叶节点存储单个恒星，内部节点存储子树质心与总质量。](/assets/images/06_progbasics_s09.png)

- **Barnes-Hut 四叉树（Quad-Tree）结构与遍历规则（Slide 9）**：
  - **叶节点（Leaf nodes）**：代表单个恒星粒子。
  - **内部节点（Interior nodes）**：存储其下属所有子粒子的**质心位置（center of mass）**以及**聚合总质量（aggregate mass）**。
  - **引力计算遍历**：为计算某一粒子所受合力，从根节点开始遍历四叉树并累加作用力。设当前内部节点对应空间区域的边长为 $L$，该区域质心到目标粒子的距离为 $D$，预设精度阈值为 $\theta$：
    - 若满足远场条件 $\frac{L}{D} < \theta$，则直接使用该内部节点的聚合质量与质心计算近似引力，不再向下遍历；
    - 否则递归进入其子节点继续细化计算。
  - **访问代价**：单个粒子预期访问的树节点数量级约为：

$$\text{Expected nodes touched} \sim \frac{\lg N}{\theta^2}$$

---

## 3. 创建并行程序的思维框架与四步法

### 3.1 并行化思维过程与加速比定义（Slide 10–11）

构建并行程序的总体思维路径可归纳为三个核心动作：
1. **识别可并行执行的工作**（Identify work that can be performed in parallel）；
2. **划分工作及其关联数据**（Partition work and associated data）；
3. **管理数据访问、通信与同步**（Manage data access, communication, and synchronization）。

对于固定规模的计算问题，并行化最核心的目标之一是**加速比（Speedup）**：

$$\text{Speedup}(P \text{ processors}) = \frac{\text{Time}(1 \text{ processor})}{\text{Time}(P \text{ processors})}$$

> 除加速比外，并行化的其他常见目标还包括追求更高的资源效率（成本、芯片面积、功耗等），或求解超出单机内存容量的大规模问题。

借鉴 Culler、Singh 与 Gupta 的经典并行架构框架，从待解问题到并行硬件执行被系统地划分为四个阶段（Slide 11）：

```text
待解问题 (Problem to solve)
   │
   ▼  【1. 分解 Decomposition】
子问题 / 任务 (Subproblems: "tasks", "work to do")
   │
   ▼  【2. 分配 Assignment】
并行线程 / 工作者 (Parallel Threads: "workers")
   │
   ▼  【3. 编排 Orchestration】
并行程序 (Parallel program: communicating threads)
   │
   ▼  【4. 映射 Mapping】
并行机器上的执行 (Execution on parallel machine)
```

> **职责归属说明**：上述四个阶段的职责既可以由**程序员**显式承担，也可以由**系统**（编译器、运行时系统、底层硬件）自动承担，或在实践中由二者共同分担。

---

### 3.2 阶段一：分解（Decomposition）与 Amdahl 定律（Slide 12–18）

#### 分解的核心目标（Slide 12）

- **定义**：将原始问题拆分为可以并发执行的若干**任务（tasks）**。
- **静态与动态**：分解不必在程序启动前静态完成，新的任务可以在程序执行过程中动态识别并生成。
- **基本原则**：至少创建足够多的任务，以使机器上的所有执行单元保持繁忙。
- **最关键环节**：**识别任务之间的数据依赖关系（或者识别依赖的缺失）**。

#### Amdahl 定律：依赖关系决定并行加速上限（Slide 13–17）

设 $S$ 为串行执行中**本质上必须串行（inherently sequential）**的部分所占的时间比例（由于存在真数据依赖，无法并行执行），则无论投入多少处理器，并行执行所能达到的最大加速比必受限于：

$$\text{Max Speedup} \le \frac{1}{S}$$

更一般地，在 $P$ 个处理器上，最大加速比公式为（Slide 17）：

$$\text{Speedup}(P) \le \frac{1}{S + \frac{1 - S}{P}}$$

课件以 $S = 0.01$、$S = 0.05$ 与 $S = 0.1$ 三条曲线展示了处理器数量增长时的加速比饱和现象：即便只有 $10\%$ 的串行部分（$S=0.1$），最大加速比永远无法超过 $10\times$；即使 $S=0.05$，上限也仅为 $20\times$；只有在 $S=0.01$ 时，上限才达到 $100\times$。

#### 简单案例：二维图像亮度翻倍与求均值（Slide 14–16）

考虑对一幅 $N \times N$ 图像执行两步计算：
- **Step 1**：将所有像素亮度翻倍（每个网格元素完全独立），串行耗时 $\sim N^2$。
- **Step 2**：计算所有像素值的平均值，串行耗时 $\sim N^2$。
- **串行实现总时间**：$T_{\text{seq}} \approx 2N^2$。

**第一次并行尝试（Slide 15）**：使用 $P$ 个处理器，Step 1 并行执行（耗时 $N^2 / P$），Step 2 保持串行（耗时 $N^2$）：

$$\text{Speedup} = \frac{2N^2}{\frac{N^2}{P} + N^2} = \frac{2}{\frac{1}{P} + 1} \le 2$$

由于 Step 2 占据了原始计算量的一半（$S = 0.5$），无论 $P$ 多大，整体加速比永远不可能超过 $2\times$。

**改进方案：并行化 Step 2（Slide 16）**：Step 1 并行执行（耗时 $N^2 / P$）；Step 2 中各处理器先并行计算各自子区域的局部和（partial sums，耗时 $N^2 / P$），随后串行合并 $P$ 个局部和（开销为 $P$）：

$$T_{\text{par}} = \frac{N^2}{P} + \left(\frac{N^2}{P} + P\right) = \frac{2N^2}{P} + P$$

$$\text{Speedup} = \frac{2N^2}{\frac{2N^2}{P} + P} = \frac{P}{1 + \frac{P^2}{2N^2}}$$

当问题规模远大于处理器数（$N \gg P$）时，合并局部和的串行开销项 $\frac{P^2}{2N^2} \to 0$，加速比趋近于理想的线性加速 $\text{Speedup} \to P$。

#### 谁负责分解？（Slide 18）

- 在绝大多数情况下，分解由**程序员**负责。
- **自动并行化编译器的困境**：对通用串行程序进行自动分解至今仍是极具挑战的研究难题。编译器必须精确分析程序并识别所有依赖；如果依赖关系取决于运行时输入数据（data-dependent，编译期未知），静态分析将束手无策。学界仅在简单规则循环嵌套（simple loop nests）上取得了一定成果，面向复杂通用代码的“魔法自动并行编译器”尚未实现。

---

### 3.3 阶段二：分配（Assignment）（Slide 19–23）

#### 分配的定义与目标（Slide 19–20）

- **定义**：将分解出的“任务（tasks，要做的事情）”指派给具体的“并行线程（threads，工作者 workers）”。
- **核心目标**：
  1. **负载均衡（Balance workload）**：避免部分工作线程过早空闲；
  2. **降低通信开销（Reduce communication costs）**：将共享数据的任务尽量分配给同一工作者。
- **执行时机**：既可在编译期/启动前**静态分配（static）**，也可在运行期间**动态分配（dynamic）**。
- **职责分工**：虽然分解大多由程序员完成，但许多并行语言与运行时系统都会接管“分配”阶段的工作。

#### 实例 1：ISPC 中的静态显式分配 vs 系统托管分配（Slide 21）

![ISPC 中的任务分配对比（Slide 21）：左侧为程序员通过 `programCount` 与 `programIndex` 手动执行的静态交错分配；右侧通过 `foreach` 构造向系统暴露独立迭代，由 ISPC 编译器/运行时管理任务到程序实例的分配。](/assets/images/06_progbasics_s21.png)

左侧代码按循环迭代分解工作，并由**程序员手动管理静态交错（interleaved）分配**，将迭代以步长 `programCount` 交错分配给各 ISPC 程序实例：

```c
export void sinx(
    uniform int N,
    uniform int terms,
    uniform float* x,
    uniform float* result)
{
    // assumes N % programCount = 0
    for (uniform int i=0; i<N; i+=programCount)
    {
        int idx = i + programIndex;
        float value = x[idx];
        float numer = x[idx] * x[idx] * x[idx];
        uniform int denom = 6;  // 3!
        uniform int sign = -1;

        for (uniform int j=1; j<=terms; j++)
        { 
            value += sign * numer / denom;
            numer *= x[idx] * x[idx];
            denom *= (2*j+2) * (2*j+3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```
> *注：原始课件左侧末行写为 `result[i] = value;`（实为笔误，正确语义应写入 `result[idx] = value;`）。此处忠实保留原课件代码。*

右侧代码同样按循环迭代分解工作，但利用 `foreach` 语法将独立任务直接暴露给系统，由**系统负责分配迭代到 ISPC 程序实例**（该抽象为动态分配留出了空间，不过当前 ISPC 实现仍采用静态分配）：

```c
export void sinx(
    uniform int N,
    uniform int terms,
    uniform float* x,
    uniform float* result)
{
    foreach (i = 0 ... N)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        uniform int denom = 6;  // 3!
        uniform int sign = -1;

        for (uniform int j=1; j<=terms; j++)
        { 
            value += sign * numer / denom;
            numer *= x[i] * x[i];
            denom *= (2*j+2) * (2*j+3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

#### 实例 2：使用 Pthreads 的静态分块分配（Slide 22）

以下 `pthreads` 示例展示了**程序员管理的静态分块（blocked）分配**：将数组前半部分指派给新创建的子线程，后半部分由主线程执行：

```c
typedef struct {
    int N, terms;
    float* x, *result;
} my_args;

void parallel_sinx(int N, int terms, float* x, float* result)
{
    pthread_t thread_id;
    my_args args;
    args.N = N/2;
    args.terms = terms;
    args.x = x;
    args.result = result;

    // launch second thread, do work on first half of array
    pthread_create(&thread_id, NULL, my_thread_start, &args);

    // do work on second half of array in main thread
    sinx(N - args.N, terms, x + args.N, result + args.N);
    pthread_join(thread_id, NULL);
}

void my_thread_start(void* thread_arg)
{
    my_args* thread_args = (my_args*)thread_arg;
    sinx(args->N, args->terms, args->x, args->result); // do work
}
```
> *注：原课件 `my_thread_start` 中指针变量定义为 `thread_args`，调用处简写为 `args->...`；且标准 `pthread_create` 回调签名返回 `void*`。此处按原课件伪代码保留。*

#### 实例 3：使用 ISPC Tasks 的动态分配（Slide 23）

```c
void foo(uniform float* input,
         uniform float* output,
         uniform int N)
{
    // create a bunch of tasks
    launch[100] my_ispc_task(input, output, N);
}
```

在此模式下，程序员仅通过 `launch[100]` 创建 100 个任务放入任务列表（`task 0, task 1, ..., task 99`），由 ISPC 运行时维护一个指向下一待执行任务的指针（`Next task ptr`）。工作线程（如 `Worker thread 0..3`）每当完成当前任务，就自动检查任务队列并为自己领取下一个未完成任务，从而实现**运行时动态分配与负载均衡**。

---

### 3.4 阶段三：编排（Orchestration）（Slide 24–25）

编排阶段将分配好任务的并行线程组织为一个完整、高效且正确的**通信并行程序**，具体涵盖四项任务：

1. **结构化通信（Structuring communication）**；
2. **添加必要的同步机制以维护依赖关系（Adding synchronization）**；
3. **在内存中合理组织数据结构（Organizing data structures in memory）**；
4. **调度任务执行顺序（Scheduling tasks）**。

**核心目标**：降低通信与同步开销、保持数据引用的时空局部性（locality）、减少运行时额外开销。底层的硬件机器细节会深刻影响编排决策——例如，若目标机器的同步原语代价极高，程序就应当更稀疏地使用同步。

---

### 3.5 阶段四：硬件映射（Mapping to Hardware）与计算/数据划分视角（Slide 26–28）

#### 映射到硬件执行单元（Slide 26–27）

映射阶段负责将逻辑上的“线程（workers）”绑定到具体的物理硬件执行单元，其执行主体因系统层级而异：
- **示例 1（操作系统映射）**：OS 将 `pthread` 映射到某个 CPU 核心的硬件执行上下文（HW execution context）。
- **示例 2（编译器映射）**：编译器将 ISPC 程序实例（program instances）映射到 CPU 的 SIMD 向量指令通道（vector instruction lanes）。
- **示例 3（硬件映射）**：GPU 硬件调度器将 CUDA 线程块（thread blocks）映射到各个 GPU 核心（SM）。

两类值得重点关注的映射权衡策略：
- **将协作紧密的相关线程映射到同一处理器**：最大化缓存局部性与片上数据共享，最小化跨核通信与同步成本。
- **将互补的无关线程映射到同一处理器**：例如将一个**带宽受限（bandwidth limited）**线程与一个**计算受限（compute limited）**线程共置在同一处理器上，以提高硬件功能单元与内存总线的综合利用率。

#### 分解计算还是分解数据？（Slide 28）

通常情况下，一个问题之所以计算量大、需要并行化，正是因为它需要操作海量数据。
- 尽管前文将并行化描述为“划分计算”，但在规则数据结构（如 $N \times N$ 矩阵/网格）问题中，将其视为**划分数据（计算随数据走，computations go with the data）**往往同样自然且等价。
- 然而，在许多复杂应用中，待做任务与数据之间的对应关系并不清晰（例如动态任务树或图搜索），此时从“划分计算”的视角切入会更加直接。

---

## 4. 完整案例剖析：二维网格 PDE 求解器（2D Grid Solver）

以下以 Culler、Singh 与 Gupta 教材中的经典二维偏微分方程（PDE）迭代求解器为例，完整走通并行化四步法，并横跨三大编程模型逐一实现（Slide 29–62）。

### 4.1 串行 Gauss-Seidel 求解算法（Slide 30–31）

问题定义：在一个 $(N+2) \times (N+2)$ 的二维网格上（内部包含 $N \times N$ 个待求解点，最外圈为固定边界条件），反复执行 **Gauss-Seidel 迭代扫描**，直至网格数值变化量低于收敛阈值 `TOLERANCE`。每个内部网格点的五点模板（5-point stencil）更新公式为：

$$A[i,j] \leftarrow 0.2 \times \big(A[i,j] + A[i,j-1] + A[i-1,j] + A[i,j+1] + A[i+1,j]\big)$$

串行 C 风格伪代码如下（Slide 31）：

```c
const int n;
float* A;                    // assume allocated to grid of N+2 x N+2 elements

void solve(float* A) {
    float diff, prev;
    bool done = false;

    while (!done) {                       // outermost loop: iterations
        diff = 0.f;                      
        for (int i=1; i<n i++) {            // iterate over non-border points of grid
            for (int j=1; j<n; j++) {
                prev = A[i,j];
                A[i,j] = 0.2f * (A[i,j] + A[i,j-1] + A[i-1,j] +
                                 A[i,j+1] + A[i+1,j]);
                diff += fabs(A[i,j] - prev);    // compute amount of change
            }
        }
        if (diff/(n*n) < TOLERANCE)         // quit if converged
            done = true;
    }
}
```
> *注：原课件第 10 行循环条件写作 `for (int i=1; i<n i++)`（省略了分号，且严格来说 $N \times N$ 内部点对应索引 $1 \dots N$，即 `<= n` 或 `< n+1`）。*

---

### 4.2 第一步：识别依赖与算法重构——从对角线波前到红黑着色（Slide 32–38）

#### 原始 Gauss-Seidel 的真依赖链（Slide 32–33）

在按行优先顺序原地（in-place）更新 `A[i,j]` 时：
- 同一行中，每个元素依赖其**左侧**刚更新完的元素 `A[i,j-1]`；
- 同一列中，每个元素依赖其**上方**刚更新完的元素 `A[i-1,j]`。

![识别二维网格求解器的依赖关系（Slide 33）：红色箭头表示行内从左到右、列内从上到下的真数据依赖，蓝色斜线标出了可以并行执行的反对角线（anti-diagonals）。](/assets/images/06_progbasics_s33.png)

由此可见，沿着**反对角线（diagonals）**方向存在相互独立的网格点：
- **优点**：确实存在并行性！潜在实现策略为：（1）将同一条对角线上的网格单元划分为任务；（2）并行更新这些单元；（3）完成后推进到下一条对角线。
- **缺点**：这种独立工作极难高效利用：
  - 在扫描的起始和末尾阶段，对角线极短，**并行度严重不足**；
  - 每完成一条对角线就必须进行一次全局同步，**同步过于频繁**（单次扫描多达 $2N-1$ 次同步）。

#### 借助领域知识重构算法：红黑着色（Red-Black Coloring）（Slide 34–35）

核心思想：**通过改变算法，使其更适合并行化**。
- 改变网格单元的更新顺序：新算法仍然迭代收敛到（近似）相同的解，只是收敛轨迹与中间浮点数值有所不同，最终依然满足误差阈值要求。
- **关键洞察**：我们必须具备求解线性方程组的 Gauss-Seidel 方法的**领域知识（domain knowledge）**，才能确认这种重排对应用而言在数学上是合法且允许的。

**红黑着色策略（Slide 35）**：将二维网格按国际象棋棋盘格交替染为**红（Red）**与**黑（Black）**两色（任何红点的上下左右 4 个邻点全为黑点，反之亦然）：
1. 并行更新**所有红点**（彼此无任何依赖）；
2. 待所有红点更新完毕后，并行更新**所有黑点**（严格满足黑点对红点新值的依赖）；
3. 重复上述过程直至收敛。

#### 分配方案与通信量对比（Slide 36–38）

在红黑求解器中，每次完整迭代的数据流与依赖关系如下（Slide 37）：
1. 并行执行红点更新；
2. 等待所有处理器完成更新（Wait）；
3. 将更新后的红点数据通信给其他处理器；
4. 并行执行黑点更新；
5. 等待所有处理器完成更新（Wait）；
6. 将更新后的黑点数据通信给其他处理器；
7. 重复执行。

对于如何将网格单元分配给各个处理器（如按行交错分配 vs 按连续行块/二维块分配，Slide 36、38）：
- **哪一种更好？** 取决于目标运行系统的硬件特征。
- **通信量对比（Slide 38）**：**分块分配（Blocked assignment）**比交错分配需要跨处理器传输少得多的边界数据——因为块内部元素的邻居大多位于同一处理器本地，只有区块边界上的元素才需要发送给相邻处理器。

---

### 4.3 数据并行模型实现（Slide 39–40）

以下是二维网格求解器的**数据并行**伪代码（为简化展示，仅写出红点更新部分）：

```c
const int n;                         
float* A = allocate(n+2, n+2));   // allocate grid

void solve(float* A) {
    bool done = false;
    float diff = 0.f;

    while (!done) {
        for_all (red cells (i,j)) {
            float prev = A[i,j];
            A[i,j] = 0.2f * (A[i-1,j] + A[i,j-1] + A[i,j] +
                             A[i+1,j] + A[i,j+1]);
            reduceAdd(diff, abs(A[i,j] - prev));
        }
        if (diff/(n*n) < TOLERANCE)
            done = true;    
    }
}
```

从四步法视角审视该实现：
- **分解（Decomposition）**：由程序员通过 `for_all` 显式指明——每个独立网格元素构成一份独立任务。
- **分配（Assignment）**：完全抽象隐藏，交由系统决定（程序员甚至无需指定）。
- **编排（Orchestration）**：由系统自动处理：
  - `for_all` 代码块结束处存在一个**隐式屏障（implicit wait）**，确保所有工作线程完成后再回到串行控制流；
  - 使用系统内置通信原语 `reduceAdd` 完成全局误差累加规约。

---

### 4.4 共享地址空间（SPMD 线程）模型实现（Slide 41–52）

在共享地址空间结合 **SPMD（Single Program, Multiple Data）** 执行模型下，所有线程执行同一份 `solve` 函数，程序员必须显式负责同步（Slide 42）。两类最常用的同步原语为：
- **锁（Locks）**：提供互斥（mutual exclusion），保证同一时刻仅有一个线程进入临界区；
- **屏障（Barriers）**：阻塞等待，直至所有参与线程均到达该同步点。

#### 初始版本（Slide 43）

假设 `n`、`done`、`diff`、`myLock`、`myBarrier` 和网格数组 `A` 均为全体线程可见的全局变量，每个 SPMD 实例根据各自不同的 `threadId` 计算所负责的行区间：

```c
int     n;                  // grid size
bool    done = false;
float   diff = 0.0;
LOCK    myLock;
BARRIER myBarrier;

// allocate grid
float* A = allocate(n+2, n+2);

void solve(float* A) {
    int threadId = getThreadId();
    int myMin = 1 + (threadId * n / NUM_PROCESSORS);
    int myMax = myMin + (n / NUM_PROCESSORS)  

    while (!done) {
        diff = 0.f;
        barrier(myBarrier, NUM_PROCESSORS);

        for (j=myMin to myMax) {
            for (i = red cells in this row) {
                float prev = A[i,j];
                A[i,j] = 0.2f * (A[i-1,j] + A[i,j-1] + A[i,j] +
                                 A[i+1,j], A[i,j+1]);
                lock(myLock)
                diff += abs(A[i,j] - prev));
                unlock(myLock);
            }
        }
        barrier(myBarrier, NUM_PROCESSORS);
        if (diff/(n*n) < TOLERANCE)            // check convergence, all threads get same answer
            done = true;
        barrier(myBarrier, NUM_PROCESSORS);
    }
}
```
> *注：原课件伪代码中保留了若干笔误（如 `A[i+1,j], A[i,j+1]` 中的逗号实为 `+`，以及行末括号/分号），此处按原样呈现。*

#### 回顾：为什么必须保证互斥？（Slide 44–45）

对共享变量执行 `diff += delta` 在机器指令层分为三步：
1. 将 `diff` 从内存加载到寄存器 `r1`（`r1 ← diff`）；
2. 将寄存器 `r2` 加到 `r1`（`r1 ← r1 + r2`）；
3. 将 `r1` 写回内存 `diff`（`diff ← r1`）。

若线程 `T0` 与 `T1` 在初始 `diff = 0`、`r2 = 1` 时发生如下交错执行，便会导致**更新丢失（lost update）**：

```text
时间   T0                  T1                  状态说明
────────────────────────────────────────────────────────────
t1     r1 ← diff                               T0 读入 0
t2                         r1 ← diff           T1 读入 0
t3     r1 ← r1 + r2                            T0 将本地 r1 置为 1
t4                         r1 ← r1 + r2        T1 将本地 r1 置为 1
t5     diff ← r1                               T0 向 diff 写入 1
t6                         diff ← r1           T1 向 diff 写入 1（正确值应为 2！）
```

因此必须将这三条指令作为一个**原子操作（atomic）**执行。常见保护机制（Slide 45）：
1. 在临界区外包裹互斥锁：`LOCK(mylock); /* critical section */ UNLOCK(mylock);`
2. 硬件支持的原子读-改-写（atomic read-modify-write）内建指令：`atomicAdd(x, 10);`
3. 某些编程语言提供一等（first-class）代码块原子语义：`atomic { /* critical section */ }`

#### 性能瓶颈诊断与局部累加优化（Slide 46–47）

Slide 43 版本的致命性能缺陷在于：**在内层 `(i, j)` 循环的每一次迭代中都执行了 `lock(myLock)` / `unlock(myLock)`**！这会导致严重的锁竞争与全部线程在临界区串行化。

**优化方案（Slide 47）**：每个工作线程先将误差变化量累加至自己的**线程局部变量 `myDiff`** 中，等本轮全部网格点计算完成后，再仅加锁一次完成全局规约（每个线程每轮迭代只加锁 1 次，而非每网格点 1 次）：

```c
int     n;                  // grid size
bool    done = false;
float   diff = 0.0;
LOCK    myLock;
BARRIER myBarrier;

// allocate grid
float* A = allocate(n+2, n+2);

void solve(float* A) {
    float myDiff; 
    int threadId = getThreadId();
    int myMin = 1 + (threadId * n / NUM_PROCESSORS);
    int myMax = myMin + (n / NUM_PROCESSORS)  

    while (!done) {
        float myDiff = 0.f;
        diff = 0.f;
        barrier(myBarrier, NUM_PROCESSORS);

        for (j=myMin to myMax) {
            for (i = red cells in this row) {
                float prev = A[i,j];
                A[i,j] = 0.2f * (A[i-1,j] + A[i,j-1] + A[i,j] +
                                 A[i+1,j], A[i,j+1]);
                myDiff += abs(A[i,j] - prev));
            }
        }
        lock(myLock);
        diff += myDiff;
        unlock(myLock);
        barrier(myBarrier, NUM_PROCESSORS);

        if (diff/(n*n) < TOLERANCE)            // check convergence, all threads get same answer
            done = true;
        barrier(myBarrier, NUM_PROCESSORS);
    }
}
```

#### 屏障剖析与“三屏障 → 单屏障”优化（Slide 48–50）

**屏障语义（Slide 48）**：`barrier(num_threads)` 是一种**保守的（conservative）**依赖表达方式，它将计算划分为清晰阶段——在任何线程开始屏障之后的任何计算之前，所有线程在屏障之前的全部计算都必须完成。

**为什么 Slide 47 循环体内需要三个屏障？（Slide 49）**
1. **第 1 个屏障**（`diff = 0.f;` 之后）：保证所有线程都已将 `diff` 清零完毕，防止跑得快的线程已经完成计算并执行 `diff += myDiff` 后，慢线程才执行 `diff = 0.f` 把结果抹零。
2. **第 2 个屏障**（`diff += myDiff;` 之后）：保证所有线程都已将各自的 `myDiff` 累加到全局 `diff`，且所有网格点更新已完毕，之后各线程才能读取完整的 `diff` 进行收敛判断（以及防止进入下一阶段读到旧网格值）。
3. **第 3 个屏障**（`if (diff/(n*n) < TOLERANCE) done = true;` 之后）：保证所有线程都已完成对当前轮 `diff` 的读取与 `done` 的判定，防止快线程提前进入下一轮 `while` 循环把 `diff` 重置为 `0.f` 破坏慢线程的收敛判断。

**单屏障优化版本（Slide 50）**：核心思想是**用空间换依赖消除（Trade off footprint for removing dependencies）**——这是并行编程中极为常见的技术。通过在连续迭代中轮换使用 3 份独立的 `diff` 变量（`float diff[3]`），消除跨迭代针对同一 `diff` 变量的反依赖（WAR/WAW），将每轮迭代的屏障数量从 3 个缩减至仅 1 个：

```c
int     n;               // grid size
bool    done = false;
LOCK    myLock;
BARRIER myBarrier;
float diff[3];  // global diff, but now 3 copies
float *A = allocate(n+2, n+2);

void solve(float* A) {
    float myDiff;   // thread local variable
    int index = 0;  // thread local variable
    diff[0] = 0.0f;
    barrier(myBarrier, NUM_PROCESSORS);  // one-time only: just for init

    while (!done) {
        myDiff = 0.0f;
        //
        // perform computation (accumulate locally into myDiff) 
        //
        lock(myLock);
        diff[index] += myDiff;    // atomically update global diff
        unlock(myLock);
        diff[(index+1) % 3] = 0.0f;
        barrier(myBarrier, NUM_PROCESSORS);
        if (diff[index]/(n*n) < TOLERANCE)
            break;
        index = (index + 1) % 3;
    }
}
```

#### 更精细的依赖表达：点对点同步（Slide 51）

屏障虽然简单，但属于**粗粒度、保守的全局依赖**（要求所有线程在屏障前的工作全部完成）。如果显式刻画特定线程间的精细依赖，就能释放更多并行度。例如两个线程之间的生产者-消费者同步：

```c
// Thread T0 (Producer)              // Thread T1 (Consumer)
// produce x, then let T1 know       // do stuff independent of x here
x = 1;                               while (flag == 0);
flag = 1;                            print x;
// do more work here...
```

上述通过 `flag` 实现的点对点同步，本质上就是一个**长度为 1 的消息队列**。

#### 数据并行 vs 共享地址空间模型对比总结（Slide 52）

| 维度 | 数据并行编程模型（Data-Parallel） | 共享地址空间模型（Shared Address Space） |
| --- | --- | --- |
| **同步机制** | 单一逻辑控制流，`forall` 循环迭代由系统并行执行（循环体末尾存在隐式屏障） | 对共享变量需显式互斥（如锁）；使用屏障表达计算阶段之间的依赖 |
| **通信机制** | 隐式蕴含在 loads/stores 中（类似共享地址空间）；对复杂通信模式提供内置原语（如 `reduce`） | 完全隐式蕴含在对共享变量的 loads/stores 操作中 |

---

### 4.5 消息传递模型实现（Slide 53–62）

#### 分布式地址空间架构与数据复制（Slide 54–56）

在消息传递机器（如通过网络互联的多台工作站集群，每台机器拥有独立的处理器、本地缓存和本地内存，Slide 54）中：
- 每个线程（进程）运行在**完全独立的私有地址空间**中，不存在共享地址空间抽象，也没有共享变量；
- 线程间全部的通信与同步都必须通过**显式发送与接收消息**完成。

对于 4 线程求解器，整个网格数据被切分为 4 份独立的内存分配，分别驻留在 4 个私有地址空间中（Slide 55）。为了正确完成边界网格点的五点模板计算，程序必须引入**数据复制（Data Replication）**——即 **幽灵单元（Ghost Cells）**（Slide 56）。

![消息传递模型中的数据复制与幽灵单元（Slide 56）：四个线程各自拥有私有地址空间。红点更新完毕后，Thread 1 发送底行、Thread 3 发送顶行给 Thread 2，存入 Thread 2 私有数组首尾两行的白色幽灵单元（Ghost Cells），随后 Thread 2 即可独立完成下一阶段的黑点更新。](/assets/images/06_progbasics_s56.png)

**幽灵单元（Ghost Cells）**：指从远程地址空间复制而来的网格边界单元；在习惯术语中，通常称这些幽灵单元所承载的数据由相邻远程线程所“拥有（owned）”。如上图所示，Thread 2 的接收逻辑如下：

```c
float* local_data = allocate(N+2, rows_per_thread+2);

int tid = get_thread_id();
int bytes = sizeof(float) * (N+2);

// receive ghost row cells (white dots)
recv(&local_data[0,0], bytes, tid-1);
recv(&local_data[rows_per_thread+1,0], bytes, tid+1);

// Thread 2 now has data necessary to perform
// future computation
```

#### 消息传递版网格求解器伪代码（Slide 57–58）

```c
int N;
int tid = get_thread_id();
int rows_per_thread = N / get_num_threads();
float* localA = allocate(rows_per_thread+2, N+2);

// assume localA is initialized with starting values
// assume MSG_ID_ROW, MSG_ID_DONE, MSG_ID_DIFF are constants used as msg ids
//////////////////////////////////////

void solve() {
    bool done = false;
    while (!done) {
        float my_diff = 0.0f;

        if (tid != 0)
            send(&localA[1,0], sizeof(float)*(N+2), tid-1, MSG_ID_ROW);
        if (tid != get_num_threads()-1)
            send(&localA[rows_per_thread,0], sizeof(float)*(N+2), tid+1, MSG_ID_ROW);

        if (tid != 0)
            recv(&localA[0,0], sizeof(float)*(N+2), tid-1, MSG_ID_ROW);
        if (tid != get_num_threads()-1)
            recv(&localA[rows_per_thread+1,0], sizeof(float)*(N+2), tid+1, MSG_ID_ROW);

        for (int i=1; i<rows_per_thread+1; i++) {
            for (int j=1; j<n+1; j++) {
                float prev = localA[i,j];
                localA[i,j] = 0.2 * (localA[i-1,j] + localA[i,j] + localA[i+1,j] + 
                                     localA[i,j-1] + localA[i,j+1]);
                my_diff += fabs(localA[i,j] - prev);
            }
        }

        if (tid != 0) {
            send(&mydiff, sizeof(float), 0, MSG_ID_DIFF);
            recv(&done, sizeof(bool), 0, MSG_ID_DONE);
        } else {
            float remote_diff;
            for (int i=1; i<get_num_threads()-1; i++) {
                recv(&remote_diff, sizeof(float), i, MSG_ID_DIFF);
                my_diff += remote_diff;
            }
            if (my_diff/(N*N) < TOLERANCE)
                done = true;
            for (int i=1; i<get_num_threads()-1; i++)
                send(&done, sizeof(bool), i, MSD_ID_DONE);
        } 
    }
}
```
> *注：原课件伪代码中 `for (int i=1; i<get_num_threads()-1; i++)` 漏掉了最后一个线程 `get_num_threads()-1`（应为 `< get_num_threads()`），且存在 `mydiff` / `my_diff`、`MSD_ID_DONE` / `MSG_ID_DONE` 拼写微差；此处保持原课件逐字忠实。*

**消息传递实现的关键工程要点（Slide 58）**：
- **计算索引**：数组下标是相对于**本地私有地址空间**的局部坐标，而非全局网格坐标。
- **批量传输（Bulk transfer）**：通信按**整行**批量打包传输，而非逐个元素发送，以摊薄消息启动延迟。
- **通信即同步**：同步同样通过消息收发隐式完成（可思考如何基于 `send`/`recv` 构造互斥锁、屏障与条件标志）。
- **高层集合通信原语**：为简化编程，消息传递库（如 MPI）通常在 `send`/`recv` 之上封装高层集合原语，例如将上述收敛判定改写为：

```c
reduce_add(0, &my_diff, sizeof(float));        // add up all my_diffs, return result to thread 0
if (pid == 0 && my_diff/(N*N) < TOLERANCE)
    done = true;
broadcast(0, &done, sizeof(bool), MSG_DONE);   // thread 0 sends done to all threads
```

#### 同步（阻塞）收发语义与死锁陷阱（Slide 59–61）

**同步阻塞 `send()` / `recv()` 语义（Slide 59）**：
- `send()`：仅当发送方收到确认（ACK），表明消息数据已经安全落入接收方地址空间时才返回。
- `recv()`：仅当接收到的消息数据已经复制到接收方地址空间，并且已向发送方回发 ACK 时才返回。

```text
Sender:                                  Receiver:
Call SEND(foo)
  Copy 'foo' -> network buffer
  Send message ────────────────────────► Call RECV(bar)
                                           Receive message
                                           Copy data into 'bar'
  Receive ack ◄─────────────────────────   Send ack
SEND() returns                           RECV() returns
```

**为什么 Slide 57 的代码在使用同步 `send`/`recv` 时存在严重问题？（Slide 60）**
- **死锁（Deadlock）！** 在 Slide 57 中，**所有线程都先调用 `send()`，之后才调用 `recv()`**。由于同步 `send()` 必须等到目标线程调用 `recv()` 并返回 ACK 才会解除阻塞，相邻线程都在等待对方接收自己发出的行数据，却没有任何线程能执行到 `recv()`，导致系统永久死锁。

**同步模式下的死锁修复方案（Slide 61）**：采用**奇偶配对（Even-Odd Pairing）**通信顺序——偶数编号线程（`tid % 2 == 0`）先发后收，奇数编号线程（`tid % 2 == 1`）先收后发，彻底打破循环等待：

```c
int N;
int tid = get_thread_id();
int rows_per_thread = N / get_num_threads();
float* localA = allocate(rows_per_thread+2, N+2);

// assume localA is initialized with starting values
// assume MSG_ID_ROW, MSG_ID_DONE, MSG_ID_DIFF are constants used as msg
//////////////////////////////////////

void solve() {
    bool done = false;
    while (!done) {
        float my_diff = 0.0f;

        if (tid % 2 == 0) {
            sendDown(); recvDown();
            sendUp();   recvUp();
        } else {
            recvUp();   sendUp();
            recvDown(); sendDown();
        }

        for (int i=1; i<rows_per_thread-1; i++) {
            for (int j=1; j<n+1; j++) {
                float prev = localA[i,j];
                localA[i,j] = 0.2 * (localA[i-1,j] + localA[i,j] + localA[i+1,j] +
                                     localA[i,j-1] + localA[i,j+1]);
                my_diff += fabs(localA[i,j] - prev);
            }
        }

        if (tid != 0) {
            send(&mydiff, sizeof(float), 0, MSG_ID_DIFF);
            recv(&done, sizeof(bool), 0, MSG_ID_DONE);
        } else {
            float remote_diff;
            for (int i=1; i<get_num_threads()-1; i++) {
                recv(&remote_diff, sizeof(float), i, MSG_ID_DIFF);
                my_diff += remote_diff;
            }
            if (my_diff/(N*N) < TOLERANCE)
                done = true;
            if (int i=1; i<gen_num_threads()-1; i++)
                send(&done, sizeof(bool), i, MSD_ID_DONE);
        } 
    }
}
```
> *注：原课件第 23 行循环边界误写为 `rows_per_thread-1`（应为 `rows_per_thread+1`），第 42 行误写为 `if (int i=1; i<gen_num_threads()-1; i++)`（应为 `for (int i=1; i<get_num_threads(); i++)`）。此处按原课件忠实记录，并在精学版给出完整可运行修正实现。*

#### 非阻塞异步收发（Non-Blocking Asynchronous `send` / `recv`）（Slide 62）

为消除阻塞等待并实现通信与计算重叠，消息传递系统提供非阻塞异步接口：
- **`send()`**：调用后**立即返回**一个句柄 `h1`。由于消息打包与发送在后台与主线程并发执行，调用线程在确认发送完成前**不得修改**传入 `send()` 的缓冲区 `foo`，但可以立即去执行其他不依赖 `foo` 的计算工作。
- **`recv()`**：仅向系统登记“将来要接收某条消息”的意图，调用后**立即返回**句柄 `h2`。调用线程可在等待消息到达期间继续执行其他计算。
- **状态检查**：通过 `checksend(h1)` 确认 `foo` 已发送完毕（此后可安全复写 `foo`）；通过 `checkrecv(h2)` 确认数据已写入 `bar`（此后可安全读取 `bar`）。

```text
Sender:                                  Receiver:
Call SEND(foo) ──► returns handle h1     Call RECV(bar) ──► returns handle h2
  [后台并发] Copy 'foo' -> net buffer      [后台并发] 等待并接收消息
  [后台并发] Send message ───────────────► [后台并发] Copy data into 'bar'
  (主线程同时执行其他计算...)                (主线程同时执行其他计算...)
Call CHECKSEND(h1)                       Call CHECKRECV(h2)
  // 确认发送完成，现可安全修改 'foo'         // 确认接收完成，现可安全读取 'bar'
```

---

## 5. 本讲总结（Slide 63）

1. **Amdahl 定律**：并行程序的总体最大加速比严格受限于程序中固有的串行执行比例 $S$。
2. **构建并行程序的四大环节**：
   - **分解（Decomposition）**：识别依赖并切分出独立可并行任务；
   - **分配（Assignment）**：将任务指派给工作线程以均衡负载、减少通信；
   - **编排（Orchestration）**：协调工作线程的通信、同步与内存数据布局；
   - **映射（Mapping）**：将逻辑工作线程映射到物理硬件执行单元。
   - 在实际工程中，这四个阶段并非完全割裂，而是**高度相互关联**的。
3. **课程推进脉络**：本讲的重点在于**识别依赖关系（Identifying dependencies）**；接下来的课程（Lecture 07–08）将进一步深入**发掘局部性（Identifying locality）**与**降低同步/通信开销（Reducing synchronization & communication）**。
