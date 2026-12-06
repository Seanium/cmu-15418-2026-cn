本文完整翻译并逐页精校 CMU 15-418 / 15-618 期中考试复习讲义（`revision_exam1.pdf`，共 **24** 页幻灯片）。内容串讲期中考试考查范围与核心知识点，依次涵盖 [ISPC 数据并行编程模型](../04_progmodels/)、[CUDA 线程层次与同步原语](../05_cuda_programming/)、共享地址空间与消息传递二维网格求解器、[静态/半静态/动态任务调度与分布式工作队列](../07_progperf1/)、[缓存一致性形式化定义与监听协议（MSI 状态机、执行轨迹与包容性）](../10_cachecoherence/)、伪共享与缓存行大小对未命中率的影响，以及 [基于目录的可扩展缓存一致性协议与存储开销优化](../11_directorycoherence/)。每一页均保留原版幻灯片插图，并紧随其后给出完整、忠实的中文翻译、代码清单与图解说明。

---

## 一、期中考试安排与题型说明（Slide 01）

### Slide 01 · 期中考试细则与考查范围

![Slide 01：期中考试安排与题型说明](/assets/slides/revision_exam1/slide-01.jpg)

**考试细则（Exam details）**

- **闭卷考试**：闭卷、禁止携带任何笔记（Closed book, closed notes）。
- **试卷规格**：A4 纸张（A4 paper）。
- **考查范围**：覆盖截至「基于监听的多处理器设计（Lecture on Snooping-Based Multiprocessor Design）」一讲为止的全部课程内容（另见 [缓存一致性协议硬件实现](../12_snoopimpl/)）。
- **作答用笔要求**：必须使用蓝色或黑色钢笔/水笔/圆珠笔作答（严禁使用铅笔或其他颜色的笔）。
- **典型题型（Typical question formats）**：
  - 简答题（Short answer）；
  - 带原理解释的选择题（Multiple choice with explanations）。

> 注脚：CMU 15-418/618, Fall 2023。

---

## 二、ISPC 数据并行与数组分配策略（Slides 02–03）

### Slide 02 · ISPC 中的 sin(x) 实现：交错式分配与核心关键字

![Slide 02：ISPC 中 sin(x) 的交错式数组分配实现与关键字说明](/assets/slides/revision_exam1/slide-02.jpg)

**ISPC 中的 $\sin(x)$（sin(x) in ISPC）**

数组元素到程序实例的「**交错式**」（Interleaved）分配。

**C++ 主机端调用代码**：`main.cpp`

```cpp
#include "sinx_ispc.h"

int N = 1024;
int terms = 5;
float* x = new float[N];
float* result = new float[N];

// initialize x here

// execute ISPC code
sinx(N, terms, x, result);
```

**ISPC 设备/向量端代码**：`sinx.ispc`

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
            value += sign * numer / denom
            numer *= x[idx] * x[idx];
            denom *= (2*j+2) * (2*j+3);
            sign *= -1;
        }
        result[idx] = value;
    }
}
```

**ISPC 核心关键字（ISPC Keywords）**：

- `programCount`：当前执行组（gang）中同时执行的程序实例数量（属于 `uniform` 统一值）。
- `programIndex`：当前程序实例在执行组（gang）中的编号（属于非统一值，即 `varying` 变化值）。
- `uniform`：类型修饰符。表示执行组中所有程序实例对该变量持有相同的值。使用 `uniform` **纯粹是一项性能优化手段，并非程序正确性所必需**。

**代码要点说明**：

- 幻灯片在右侧 `sinx.ispc` 中以红色高亮标出了 ISPC 扩展关键字 `export`、`uniform`、`programCount` 与 `programIndex`。
- 外层循环步长为 `programCount`，每个程序实例在每轮迭代中访问索引 `idx = i + programIndex`，因此同一时刻执行组内相邻的 SIMD 通道读取连续相邻的数组元素 `x[i], x[i+1], ..., x[i + programCount - 1]`，形成规整的向量加载（packed vector load）。
- 内层循环利用泰勒级数展开计算正弦值：$\sin(x) \approx x - \frac{x^3}{3!} + \frac{x^5}{5!} - \frac{x^7}{7!} + \cdots$。注：`value += sign * numer / denom` 末尾省略分号系忠实保留原幻灯片书写。

> 注脚：CMU 15-418/618, Fall 2023。

### Slide 03 · ISPC 中的 sin(x) 版本 2：分块式分配

![Slide 03：ISPC 中 sin(x) 版本 2 的分块式数组分配实现](/assets/slides/revision_exam1/slide-03.jpg)

**ISPC 中的 $\sin(x)$：版本 2（sin(x) in ISPC: version 2）**

数组元素到程序实例的「**分块式**」（Blocked）分配。

**C++ 主机端调用代码**：`main.cpp`

```cpp
#include "sinx_ispc.h"

int N = 1024;
int terms = 5;
float* x = new float[N];
float* result = new float[N];

// initialize x here

// execute ISPC code
sinx(N, terms, x, result);
```

**ISPC 代码**：`sinx.ispc`

```c
export void sinx(
    uniform int N,
    uniform int terms,
    uniform float* x,
    uniform float* result)
{
    // assume N % programCount = 0
    uniform int count = N / programCount;
    int start = programIndex * count;
    for (uniform int i=0; i<count; i++)
    {
        int idx = start + i;
        float value = x[idx];
        float numer = x[idx] * x[idx] * x[idx];
        uniform int denom = 6;  // 3!
        uniform int sign = -1;

        for (uniform int j=1; j<=terms; j++)
        {
            value += sign * numer / denom
            numer *= x[idx] * x[idx];
            denom *= (j+3) * (j+4);
            sign *= -1;
        }
        result[idx] = value;
    }
}
```

**分配模式与代码勘误说明**：

- 本版本将长度为 `N` 的数组划分为 `programCount` 个连续块，每块大小为 `count = N / programCount`，编号为 `programIndex` 的实例负责连续区间 `[programIndex * count, (programIndex + 1) * count)`。与 Slide 02 的交错式分配不同，同一时刻不同程序实例访问的内存地址间隔为 `count` 个元素，因而会触发跨步访存（gather/scatter 指令）而非连续向量加载。
- 译注：代码中 `value += sign * numer / denom` 漏写分号以及 `denom *= (j+3) * (j+4);` 均忠实保留自原幻灯片；按泰勒级数奇数阶乘递推，此处与 Slide 02 一致应为 `denom *= (2*j+2) * (2*j+3);`。

> 注脚：CMU 15-418/618, Fall 2023。

---

## 三、CUDA 线程层次、基础语法与同步原语（Slides 04–06）

### Slide 04 · 网格、线程块与线程的二维层次结构

![Slide 04：CUDA 网格、线程块与线程的二维层次示意图](/assets/slides/revision_exam1/slide-04.jpg)

**网格、线程块与线程（Grid, Block, and Thread）**

- `gridDim`：网格（Grid）的维度尺寸。
- `blockIdx`：当前线程块（Block）在网格中的索引。
- `blockDim`：线程块（Block）的维度尺寸。
- `threadIdx`：当前线程（Thread）在所属线程块中的索引。

**红色思考题**：为什么没有 `gridIdx` 和 `threadDim`？（*Why not have gridIdx and threadDim?*）

**右侧 CUDA Grid 结构图详解**：

- 整个外框表示一个二维 **CUDA Grid**，其水平宽度标为 `gridDim.x`，垂直高度标为 `gridDim.y`。图中展示了一个 $3 \times 3$ 的线程块网格，包含 $9$ 个线程块：第一行依次为 `blockIdx (0,0)`、`blockIdx (1,0)`、`blockIdx (2,0)`；第二行为 `blockIdx (0,1)`、`blockIdx (1,1)`、`blockIdx (2,1)`；第三行为 `blockIdx (0,2)`、`blockIdx (1,2)`、`blockIdx (2,2)`（$x$ 轴向右递增，$y$ 轴向下递增）。
- 每个线程块内部同样是一个二维网格，水平宽度标为 `blockDim.x`，垂直高度标为 `blockDim.y`。图中每个线程块包含 $3 \times 3 = 9$ 个线程，块内线程索引 `threadIdx` 从左上角 `(0, 0)` 排布至右下角 `(2, 2)`。
- 思考题解析：一次核函数启动只对应**唯一一个网格**（Grid），因此无需用 `gridIdx` 区分多个网格；而**线程**（Thread）是不可再分的最小标量执行单元，不存在内部维度尺寸，因此没有 `threadDim`。

> 注脚：CMU 15-418/618, Fall 2023。

### Slide 05 · CUDA 基本语法：主机端启动与设备端核函数

![Slide 05：CUDA 基本语法——主机端核函数启动与设备端 SPMD 矩阵加法实现](/assets/slides/revision_exam1/slide-05.jpg)

**基本 CUDA 语法（Basic CUDA syntax）**

**上半部分：运行在 CPU 上的常规应用线程（主机端，the "host"）**

- **主机（Host）代码**：串行执行，作为常规 C/C++ 应用程序的一部分运行在 CPU 上。
- **批量启动大量 CUDA 线程**：「启动一个由 CUDA 线程块构成的网格（launch a grid of CUDA thread blocks）」。当所有线程终止后，该调用在逻辑上返回。箭头指向核函数启动语句 `matrixAdd<<<numBlocks, threadsPerBlock>>>(A, B, C);`。

```cpp
const int Nx = 12;
const int Ny = 6;

dim3 threadsPerBlock(4, 3, 1);
dim3 numBlocks(Nx/threadsPerBlock.x,
               Ny/threadsPerBlock.y, 1);

// assume A, B, C are allocated Nx x Ny float arrays

// this call will trigger execution of 72 CUDA threads:
// 6 thread blocks of 12 threads each
matrixAdd<<<numBlocks, threadsPerBlock>>>(A, B, C);
```

**下半部分：设备端核函数的 SPMD 执行（SPMD execution of device kernel function）**

- **CUDA 设备（Device）代码**：核函数（`__global__` 关键字标明这是一个 CUDA 核函数）运行在 GPU 上。箭头指向 `__global__`。
- **全局线程坐标计算**：每个线程根据其在所属线程块中的位置（`threadIdx`）以及该线程块在网格中的位置（`blockIdx`），计算出自己在整个网格中的全局线程编号。箭头指向 `int i` 与 `int j` 的计算语句。

```cpp
// kernel definition
__global__ void matrixAdd(float A[Ny][Nx],
                          float B[Ny][Nx],
                          float C[Ny][Nx])
{
    int i = blockIdx.x * blockDim.x + threadIdx.x;
    int j = blockIdx.y * blockDim.y + threadIdx.y;

    C[j][i] = A[j][i] + B[j][i];
}
```

- 图中参数换算：`threadsPerBlock = (4, 3, 1)` 表示每个线程块含 $4 \times 3 = 12$ 个线程；`numBlocks = (12/4, 6/3, 1) = (3, 2, 1)` 表示网格含 $3 \times 2 = 6$ 个线程块；共启动 $6 \times 12 = 72$ 个 CUDA 线程，恰好一对一覆盖 $12 \times 6$ 的二维矩阵。

> 注脚：CMU 15-418/618, Fall 2023。

### Slide 06 · CUDA 同步原语与隐式屏障

![Slide 06：CUDA 同步原语——块内屏障、原子操作与主机设备同步](/assets/slides/revision_exam1/slide-06.jpg)

**CUDA 同步构造（CUDA synchronization constructs）**

- **`__syncthreads()`**
  - 屏障（Barrier）：等待当前线程块（block）内的所有线程全部到达此执行点后再继续执行。
- **原子操作（Atomic operations）**
  - 例如：`float atomicAdd(float* addr, float amount)`；
  - 同时支持对全局内存（global memory）变量与共享内存（shared memory）变量执行原子操作。
- **主机/设备同步（Host/device synchronization）**
  - 在核函数返回时，存在跨越网格内全部线程的隐式屏障（Implicit barrier across all threads at return of kernel）。

> 注脚：CMU 15-418/618, Fall 2023。

---

## 四、共享地址空间与消息传递网格求解器（Slides 07–08）

### Slide 07 · 共享地址空间网格求解器（SPMD 执行模型）

![Slide 07：共享地址空间网格求解器——局部累加与迭代末全局归约优化](/assets/slides/revision_exam1/slide-07.jpg)

**共享地址空间求解器（SPMD 执行模型）（Shared address space solver, SPMD execution model）**

**核心性能优化思路**：通过先在本地累加局部和（partial sum），再在整轮迭代结束时完成全局归约（global reduction），从而显著提升性能（*Improve performance by accumulating into partial sum locally, then complete reduction globally at the end of the iteration.*）。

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
        lock(myLock);
        diff += myDiff;
        unlock(myLock);
        barrier(myBarrier, NUM_PROCESSORS);
        if (diff/(n*n) < TOLERANCE)     // check convergence, all threads get same answer
            done = true;
        barrier(myBarrier, NUM_PROCESSORS);
    }
}
```

**幻灯片红色标注详解**：

- 第一条红色箭头指向 `myDiff += abs(A[i,j] - prev));`：**计算每个工作线程的局部和**（*compute per worker partial sum*），配合循环前红色高亮的 `float myDiff = 0.f;`。
- 红色方框框出 `lock(myLock); diff += myDiff; unlock(myLock);`，第二条红色箭头标注：**现在每个线程每轮迭代只需加锁一次，而不再是每轮 `(i, j)` 循环迭代都加锁一次！**（*Now only lock once per thread, not once per (i,j) loop iteration!*）
- 三处 `barrier` 的分工：第一处屏障确保所有线程将 `diff = 0.f` 清零完毕后才开始本轮累加，避免将某线程刚归约完的值清零；第二处屏障确保全部线程的 `myDiff` 都已归约进全局 `diff`，再由所有线程一致判断收敛条件 `diff/(n*n) < TOLERANCE`；第三处屏障确保全部线程完成对 `done` 的更新和检查，防止快线程提前进入下一轮并将 `diff` 重置为 `0`。
- 译注：上述伪代码忠实保留了原幻灯片的书写细节（如 `myMax` 行末省略分号、`A[i+1,j], A[i,j+1]` 逗号笔误、`abs(...)` 多余右括号以及内层 `for` 省略一重右花括号）。

> 来源与注脚：Grid solver example from: Culler, Singh, and Gupta · 第 7 页 · CMU 15-418/618, Fall 2024。

### Slide 08 · 消息传递网格求解器

![Slide 08：消息传递网格求解器——显式幽灵行收发与线程 0 全局归约](/assets/slides/revision_exam1/slide-08.jpg)

**消息传递求解器（Message passing solver）**

**整体结构概述**：与共享地址空间求解器的结构相似，但现在所有通信都通过显式的消息发送（`send`）和接收（`recv`）完成（*Similar structure to shared address space solver, but now communication is explicit in message sends and receives*）。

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

**左侧四段红色括号标注详解**：

1. **向「相邻线程」发送并接收幽灵行（Send and receive ghost rows to "neighbor threads"）**：幻灯片以灰底红字高亮了四条边界通信调用——每个非首尾线程将自身首行 `localA[1,0]` 发给上方邻居 `tid-1`、将末行 `localA[rows_per_thread,0]` 发给下方邻居 `tid+1`，再分别将邻居传来的数据接收到上下两条幽灵行 `localA[0,0]` 与 `localA[rows_per_thread+1,0]`。注意若底层 `send` 为同步阻塞实现，相邻线程同时先发后收可能引发死锁。
2. **执行网格计算（Perform computation, just like in shared address space version of solver）**：对本地负责的 `rows_per_thread` 行内部节点逐一执行五点模板更新并累加局部差值 `my_diff`。
3. **所有工作线程将本地 `my_diff` 发送给线程 0（All threads send local my_diff to thread 0）**：所有 `tid != 0` 的线程发送 `my_diff` 给 0 号线程，并阻塞等待接收收敛标志 `done`。
4. **线程 0 计算全局 `diff`、评估终止谓词并将结果发回所有其他线程（Thread 0 computes global diff, evaluates termination predicate and sends result back to all other threads）**：0 号线程循环接收各工作线程的 `remote_diff` 并累加，判断是否满足 `my_diff / (N * N) < TOLERANCE`，最后将 `done` 逐一发回各线程。
- 译注：原幻灯片伪代码存在若干笔误（如 `j<n+1` 中的小写 `n`、`&mydiff` 漏下划线、`MSD_ID_DONE` 拼写以及循环上界 `i<get_num_threads()-1` 漏掉最后一个线程 `get_num_threads()-1`），此处忠实保留原貌以供对照。

> 来源与注脚：Example pseudocode from: Culler, Singh, and Gupta · 第 8 页 · CMU 15-418/618, Fall 2024。

---

## 五、任务分配策略、粒度控制与分布式工作队列（Slides 09–13）

### Slide 09 · 静态任务分配：分块与交错对比

![Slide 09：静态任务分配——分块分配与交错分配的二维网格对比示意图](/assets/slides/revision_exam1/slide-09.jpg)

**静态分配（Static assignment）**

- **工作到线程的分配关系是预先确定的（pre-determined）**：
  - 不一定在编译期确定（分配算法可以依赖输入数据规模、线程数量等运行时参数）。
- **回顾网格求解器示例**：为每个线程（工作单元）分配数量相等的网格单元（工作量）：
  - 我们讨论过两种将工作静态分配给工作线程的方式：**分块式**（blocked）与**交错式**（interleaved）。
- **静态分配的优良性质**：实现简单，本质上**零运行时开销**（在此示例中，实现任务分配所需的额外工作仅仅是一点索引算术运算）。

**中部网格对比图详解**：

图示将一个 $12 \times 12$ 的二维点阵任务分配给 4 个处理器（`P1`、`P2`、`P3`、`P4`）：

- **左图 — 分块分配（Blocked Assignment）**：网格按连续行切成 4 大块，每块 3 行——`P1` 负责第 1–3 行，`P2` 负责第 4–6 行，`P3` 负责第 7–9 行，`P4` 负责第 10–12 行。这种划分边界周长最短、空间局部性好，适合计算量均匀的场景。
- **右图 — 交错分配（Interleaved Assignment）**：网格逐行轮流分配——自上而下依次为 `P1, P2, P3, P4, P1, P2, P3, P4, P1, P2, P3, P4`。当计算开销在空间上呈局部聚集分布（例如某些区域更密集）时，交错分配能更均衡地分摊负载，但会增加处理器间的边界通信。

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 10 · 半静态任务分配：粒子模拟与自适应网格

![Slide 10：半静态分配——粒子模拟四叉树划分与绕流自适应网格分区示意图](/assets/slides/revision_exam1/slide-10.jpg)

**「半静态」分配（"Semi-static" assignment）**

- **任务计算开销在近期未来是可预测的（predictable for near-term future）**：
  - 核心思想：近期过去（recent past）的开销能够很好地预测近期未来（near future）的开销。
- **应用程序周期性地对自身进行性能剖析并重新调整分配（periodically profiles itself and re-adjusts assignment）**：
  - 在相邻两次重新调整的时间间隔内，任务分配方案保持「静态」。

**两大典型应用图解**：

- **左图 — 粒子模拟（Particle simulation）**：
  - 图中展示了一幅二维四叉树（Quadtree）空间划分图，黑点代表模拟空间中的粒子；粒子稀疏的区域保持较大网格单元，而粒子密集聚集的右上角与中部偏右区域被递归细分为更小的子单元格，以平衡各处理器分摊的粒子数。
  - 原文说明：随着粒子在模拟过程中不断移动而重新分配粒子（若粒子运动缓慢，则无需频繁执行重分配）。
- **右图 — 自适应网格（Adaptive mesh）**：
  - 图中展示了一幅绕多段机翼（airfoil）的二维非结构化三角形计算流体力学（CFD）网格，机翼表面附近网格极度加密，远场网格稀疏；网格通过四种颜色（浅紫蓝、亮蓝、大红、浅橙红）划分为 4 个连通分区，分别映射到不同处理器上。
  - 原文说明：随着物体移动或物体表面流场变化，网格结构会随之改变，但变化发生得较慢（图中颜色标识了网格各部分到不同处理器的分配归属）。
  - 图片来源：`Image credit: http://typhon.sourceforge.net/spip/spip.php?article22`。

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 11 · 动态任务分配与共享计数器

![Slide 11：动态任务分配——串行素性检测与基于共享计数器的 SPMD 并行实现](/assets/slides/revision_exam1/slide-11.jpg)

**动态分配（Dynamic assignment）**

程序在运行时动态决定任务分配，以确保计算负载分布均衡。（任务的执行时间，或任务的总数量，是**不可预测的**，即 unpredictable。）

**左侧：串行程序（相互独立的循环迭代）（Sequential program: independent loop iterations）**

```cpp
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

**右侧：并行程序（多线程 SPMD 执行，共享地址空间模型）（Parallel program: SPMD execution by multiple threads, shared address space model）**

```cpp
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

**红色标注说明**：

- 右侧代码中，临界区三行 `lock(counter_lock); i = counter++; unlock(counter_lock);` 以红色高亮并由红色括号引出，旁注为 `atomic_incr(counter);`，表示可用单条原子自增指令替代显式加锁/解锁来获取下一个任务编号。
- 译注：左侧串行代码声明了 `bool* prime` 而循环体内写作 `is_prime[i]`，此处忠实保留原幻灯片文本。

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 12 · 增大任务粒度以降低同步开销

![Slide 12：增大任务粒度——每次领取 10 个元素及任务时间与临界区时间占比示意图](/assets/slides/revision_exam1/slide-12.jpg)

**增大任务粒度（Increasing task granularity）**

**左侧代码实现**：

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

**底部核心要点**：

- **粗粒度划分（Coarse granularity partitioning）**：1 个「任务」包含 `10` 个元素（代码中以红色高亮 `GRANULARITY = 10` 以及临界区内的 `i = counter; counter += GRANULARITY;`）。
- **降低同步开销（Decreased synchronization cost）**：进入临界区的次数减少为原来的 $1/10$（*Critical section entered 10 times less*）。

**右侧执行时间线示意图详解**：

- 右侧纵向堆叠的深蓝色矩形条代表线程依次执行的各个粗粒度任务块（块高度不一，反映不同任务批次的计算耗时差异），顶部第一个大蓝块标为 **Time in task 0**（任务 0 的执行时间）。
- 相邻深蓝色任务块之间极窄的白色横缝标为 **Time in critical section**（临界区耗时）。图示直观对比了两者比例：增大任务粒度后，绝大部分时间都用于有效计算，同步临界区开销被大幅摊薄。
- 译注：原幻灯片此处将数组类型写作 `float* x` 且声明了 `bool* prime` 而内层写入 `is_prime[j]`，忠实保留原样。

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 13 · 分布式工作队列与工作窃取

![Slide 13：分布式工作队列与任务窃取架构示意图](/assets/slides/revision_exam1/slide-13.jpg)

**分布式工作队列（Distributed work queues）**

- **高昂的同步与通信开销仅发生在窃取（stealing）过程中**：
  - 而并非在线程每次领取新任务时都发生；
  - **仅在必要时才发生窃取（Stealing occurs only when necessary）**，以保证良好的负载均衡。
- **带来更高的局部性（increased locality）**：
  - 常见情况：线程直接处理由自己创建的任务，形成良好的**生产者-消费者局部性（producer-consumer locality）**。
- **实现挑战（Implementation challenges）**：
  - 向谁窃取？（Who to steal from?）
  - 每次窃取多少任务？（How much to steal?）
  - 如何检测整个程序已经终止？（How to detect program termination?）
  - 如何在维持互斥正确性的同时，确保本地队列访问足够高效？（Ensuring local queue access is fast while preserving mutual exclusion）

**右下方架构示意图详解**：

- 顶部两排长短不一的蓝色圆角矩形代表耗时各异的待执行任务；这些任务通过向下的箭头被分散压入 4 条彼此独立的竖直本地任务队列中。
- 每条队列底部通过向下的箭头连接至对应的黄色虚线框工作线程 `T1`、`T2`、`T3`、`T4`。正常情况下每个线程仅访问自己的本地队列，避免全局中心队列的锁竞争；只有当某线程的本地队列变空时，才会跨队列从其他忙碌线程窃取任务。

> 注脚：CMU 15-418/618, Fall 2024。

---

## 六、缓存一致性定义、监听协议与包容性（Slides 14–18）

### Slide 14 · 缓存一致性的动机与三大形式化条件

![Slide 14：缓存一致性的动机与一致性地址空间的三大形式化条件](/assets/slides/revision_exam1/slide-14.jpg)

**缓存一致性（Cache coherence）**

**为什么需要缓存一致性？（Why cache coherence?）**

通俗地说（Hand-wavy answer）：当两个处理器对同一个共享变量执行读写操作时，我们希望共享内存表现出符合「直觉」的行为——在另一个处理器向该变量写入之后再执行读取，应当返回新写入的值（尽管由于多核私有缓存的存在，数据在系统中存在多份副本）。

**一致性地址空间的三项要求（Requirements of a coherent address space）**：

1. 处理器 $P$ 对地址 $X$ 的读操作若紧随处理器 $P$ 自身对地址 $X$ 的写操作之后，则应当返回 $P$ 写入的值（*假设期间没有其他处理器对 $X$ 执行过写操作*）。
2. 某处理器对地址 $X$ 的读操作若发生在另一处理器对 $X$ 的写操作之后，且读写之间在时间上相隔足够远，则返回被写入的值（*假设期间没有其他对 $X$ 的写操作发生*）。
3. 对同一内存位置的写操作是串行化的（serialized）；任意两个处理器对同一位置发起的两次写操作，必须被所有处理器以相同的顺序观测到。（*示例：若先向地址 $X$ 写入 $1$ 再写入 $2$，则任何处理器都不应先观测到 $2$ 再观测到 $1$。*）

**底部红色三条条件归纳**：

- **条件 1 — 程序顺序（program order）**：与单处理器系统的行为预期一致。
- **条件 2 — 写传播（write propagation）**：写操作的消息最终必须传达给其他处理器。**注意：缓存一致性的定义并未规定写操作在何时（when）精确完成传播。**
- **条件 3 — 写序列化（write serialization）**。

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 15 · 基于失效的缓存一致性实现：监听协议

![Slide 15：实现缓存一致性——基于失效协议的核心思想与监听协议特点](/assets/slides/revision_exam1/slide-15.jpg)

**实现缓存一致性（Implementing cache coherence）**

**基于失效的协议（Invalidation-based protocols）核心思想**：在向某个缓存行写入数据之前，必须先获取该缓存行的**独占访问权（exclusive access）**（*before writing to a cache line, obtain exclusive access to it*）。

**监听机制（SNOOPING）**：

- 每个缓存将自身的缓存未命中（cache misses）**广播**（broadcasts）给所有其他缓存，并等待其他缓存作出响应后再继续执行。
- **优点（Good）**：设计简单、延迟低（simple, low latency）。
- **缺点（Bad）**：广播流量限制了系统的可扩展性（broadcast traffic limits scalability）。

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 16 · MSI 缓存一致性状态转换图

![Slide 16：MSI 缓存一致性协议状态转换图](/assets/slides/revision_exam1/slide-16.jpg)

**MSI 状态转换图（MSI state transition diagram）**

**右上角图例说明**：

- **`A / B` 记号含义**：当缓存控制器观测到动作/事件 `A` 时，执行动作 `B`（`--` 表示无总线响应动作）。
- **蓝色虚线箭头**：总线广播发起的事务（Broadcast / bus initiated transaction）。
- **黑色实线箭头**：本地处理器发起的事务（Processor initiated transaction）。

**状态转换图完整解析**：

图中自上而下排列三个圆形状态节点：**M**（Modified，已修改/脏独占）、**S**（Shared，共享）与 **I**（Invalid，无效）。所有状态迁移边严格如下表所示：

| 当前状态 | 观测事件 `A` | 执行动作 `B` | 下一状态 | 箭头类型（发起源） |
| :--- | :--- | :--- | :--- | :--- |
| **I (Invalid)** | `PrRd`（处理器读） | `BusRd`（发出总线读） | **S (Shared)** | 黑色实线（处理器发起） |
| **I (Invalid)** | `PrWr`（处理器写） | `BusRdX`（发出总线独占读） | **M (Modified)** | 黑色实线（处理器发起） |
| **S (Shared)** | `PrRd`（处理器读） | `--`（命中，无总线动作） | **S (Shared)** | 黑色实线（自环，处理器发起） |
| **S (Shared)** | `BusRd`（监听到总线读） | `--`（保持共享，无动作） | **S (Shared)** | 蓝色标签（自环，总线广播） |
| **S (Shared)** | `PrWr`（处理器写） | `BusRdX`（发出总线独占读以失效他人） | **M (Modified)** | 黑色实线（处理器发起） |
| **S (Shared)** | `BusRdX`（监听到总线独占读） | `--`（直接置无效） | **I (Invalid)** | 蓝色虚线（总线广播） |
| **M (Modified)** | `PrRd`（处理器读） | `--`（命中，无总线动作） | **M (Modified)** | 黑色实线（自环，处理器发起） |
| **M (Modified)** | `PrWr`（处理器写） | `--`（命中，无总线动作） | **M (Modified)** | 黑色实线（自环，处理器发起） |
| **M (Modified)** | `BusRd`（监听到总线读） | `flush`（将脏行刷回总线/内存） | **S (Shared)** | 蓝色虚线（总线广播） |
| **M (Modified)** | `BusRdX`（监听到总线独占读） | `flush`（将脏行刷回总线/内存并置无效） | **I (Invalid)** | 蓝色虚线（总线广播） |

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 17 · MSI 协议执行轨迹示例（Assignment 2, Problem 3）

![Slide 17：Assignment 2 第 3 题——双核 P0 与 P1 执行 MSI 协议的完整状态演进表](/assets/slides/revision_exam1/slide-17.jpg)

**作业 2，第 3 题（Assignment 2, Problem 3）**

**初始条件**：执行开始时，变量 `X` 和 `Y` 的值均为 `0`（位于不同缓存行），且两个处理器 `P0` 与 `P1` 缓存中初始均为无效态 `I`。（*X and Y have value 0 at start of execution.*）

**执行轨迹表**（下表忠实对应原幻灯片各单元格的填写方式：**加粗项**为原幻灯片该行显式标出的状态/数值，原幻灯片留白的单元格表示与上一行状态保持不变，括号内为延续的当前状态以便对照查验）：

| 执行动作（Action） | P0 X | P0 Y | P1 X | P1 Y | 协议事务说明 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **Initial** | **I** | **I** | **I** | **I** | 初始两核缓存均为空 |
| `P0: LD X` | **S/0** | *(I)* | *(I)* | *(I)* | P0 读未命中，发 `BusRd`，从内存取回 `0` |
| `P1: LD X` | **S/0** | *(I)* | **S/0** | *(I)* | P1 读未命中，发 `BusRd`，两核共享 `0` |
| `P0: ST X ← 1` | **M/1** | *(I)* | **I** | *(I)* | P0 写共享行，发 `BusRdX`，使 P1 的 `X` 失效 |
| `P0: ST X ← 2` | **M/2** | *(I)* | *(I)* | *(I)* | P0 写 `M` 态命中，直接本地更新为 `2` |
| `P1: ST X ← 3` | **I** | *(I)* | **M/3** | *(I)* | P1 写未命中发 `BusRdX`，P0 刷出 `X` 并转 `I`，P1 写 `3` |
| `P1: LD X` | *(I)* | *(I)* | **M/3** | *(I)* | P1 读 `M` 态命中，保持 `M/3` |
| `P0: LD X` | **S/3** | *(I)* | **S/3** | *(I)* | P0 读未命中发 `BusRd`，P1 刷出 `3` 并降级为 `S` |
| `P0: ST X ← 4` | **M/4** | *(I)* | **I** | *(I)* | P0 写 `S` 态发 `BusRdX`，P1 的 `X` 失效 |
| `P1: LD X` | **S/4** | *(I)* | **S/4** | *(I)* | P1 读未命中发 `BusRd`，P0 刷出 `4` 并降级为 `S` |
| `P0: LD Y` | *(S/4)* | **S/0** | *(S/4)* | *(I)* | P0 读 `Y` 未命中，发 `BusRd`，从内存取回 `0` |
| `P0: ST Y ← 1` | **S/4** | **M/1** | **S/4** | *(I)* | P0 写 `Y` 发 `BusRdX` 升级为 `M/1`（`X` 保持 `S/4`） |
| `P1: ST Y ← 2` | *(S/4)* | **I** | *(S/4)* | **M/2** | P1 写 `Y` 未命中发 `BusRdX`，P0 刷出 `Y` 并转 `I`，P1 写 `2` |

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 18 · 多级缓存的包容性属性

![Slide 18：多级缓存的包容性属性与 L2 独占监听机制](/assets/slides/revision_exam1/slide-18.jpg)

**缓存的包容性属性（Inclusion property of caches）**

- **更靠近处理器的缓存中的所有缓存行，也必然同时存在于更远离处理器的缓存中**（*All lines in closer [to processor] cache are also in farther [from processor] cache*）：
  - 例如：L1 缓存的内容是 L2 缓存内容的子集（$\text{L1} \subseteq \text{L2}$）；
  - 因此，所有与 L1 相关的总线事务必然也与 L2 相关，从而**只需由 L2 监听互连总线即已足够**（不必干扰高频访问的 L1 缓存）。
- **若某缓存行在 L1 中处于拥有态（MSI/MESI 中的 `M` 态），则它在 L2 中也必须处于拥有态**（*If line is in owned state (M in MSI/MESI) in L1, it must also be in owned state in L2*）：
  - 这使得 L2 无需向 L1 查询任何信息，即可直接判断某条总线事务是否正在请求 L1 中已被修改的缓存行。

> 注脚：CMU 15-418/618, Fall 2024。

---

## 七、人为通信、伪共享与缓存行大小的影响（Slides 19–20）

### Slide 19 · 人为通信、固有通信与伪共享

![Slide 19：人为通信、固有通信与跨分区边界缓存行引发的伪共享示意图](/assets/slides/revision_exam1/slide-19.jpg)

**人为通信与固有通信对比（Artifactual vs. inherent communication）**

**左侧三大核心概念**：

- **固有通信（INHERENT COMMUNICATION）**：由并行算法与问题划分本身决定的、处理器之间为完成计算所必须交换的数据通信。
- **人为通信（ARTIFACTUAL COMMUNICATION）**：并非算法本身需要，而是由底层硬件体系结构特征（如有限缓存容量、缓存行传输粒度、伪共享等）额外引入的通信。
- **伪共享（FALSE SHARING）**：人为通信的最典型诱因之一。

**右侧二维网格与伪共享图解**：

- 图中展示了一个 $12 \times 12$ 的二维数据点阵，被一条垂直中线一分为二：左侧 6 列分配给处理器 `P1`，右侧 6 列分配给处理器 `P2`。
- 图下方文字注明：**按图示方式划分问题。每个处理器仅读写属于自己的本地数据。**（*Problem assignment as shown. Each processor reads/writes only from its local data.*）由此可见，该任务划分的**固有通信量为零**。
- 然而，图中用红色方框标出了一条横向包含 4 个连续数据元素的 **Cache line**（缓存行），该缓存行恰好横跨垂直中线——左侧 2 个元素归属 `P1`，右侧 2 个元素归属 `P2`。由于行主序存储且缓存一致性协议以整个缓存行为粒度执行写失效，即使 `P1` 和 `P2` 只修改各自毫不相干的变量，写操作仍会反复使对方缓存中的同一缓存行失效，引发剧烈的**伪共享（人为通信）**。

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 20 · 缓存行大小对未命中率与各类未命中占比的影响

![Slide 20：1 MB 缓存仿真下缓存行大小对四类并行应用未命中率及五种未命中占比的影响](/assets/slides/revision_exam1/slide-20.jpg)

**缓存行大小对未命中率的影响（Impact of cache line size on miss rate）**

**副标题**：1 MB 缓存的仿真结果（四个典型应用程序）（*Results from simulation of a 1 MB cache (four example applications)*）

**图表结构与坐标轴说明**：

- 两张堆叠柱状图的横轴均为**缓存行大小（Cache Line Size）**，分别测试了 `8`、`16`、`32`、`64`、`128`、`256` 字节六档配置；纵轴均为**未命中率百分比（Miss Rate %）**。
- 柱状图自上而下分为五类未命中（对应图例自上而下顺序）：
  1. **Upgrade**（白色）：升级未命中（如缓存行从 `S` 态写升级至 `M` 态）；
  2. **False sharing**（浅灰色）：伪共享一致性未命中；
  3. **True sharing**（中灰色）：真共享一致性未命中；
  4. **Capacity/Conflict**（深灰色）：容量/冲突未命中；
  5. **Cold**（黑色）：冷启动（强制）未命中。

**四类应用的实证趋势解读**：

- **左图（纵轴范围 $0\% \text{–} 0.6\%$，低未命中率组）**：
  - **Barnes-Hut**：总未命中率极低（8 B 时约 $0.07\%$），随着缓存行增大到 32–64 B，真共享未命中下降使总未命中率降至最低（约 $0.035\%$）；增至 128–256 B 后，浅灰色的伪共享未命中明显抬升，总未命中率微幅反弹至约 $0.04\%$。
  - **Radiosity**：8 B 时总未命中率约 $0.205\%$（由真共享、升级与冷未命中主导）；增大缓存行后冷未命中和真共享显著下降，总未命中率单调缓降至 128–256 B 的约 $0.115\%$，但与此同时伪共享占比持续攀升，在 256 B 时已占总未命中的近四成。
- **右图（纵轴范围 $0\% \text{–} 12\%$，高未命中率组）**：
  - **Ocean Sim**：具有良好的空间局部性且极少发生伪共享，总未命中率随缓存行增大单调锐减，从 8 B 时的约 $2.5\%$（以容量/冲突未命中为主）一路降至 256 B 时的约 $0.55\%$。
  - **Radix Sort**：呈现出剧烈的 **U 型曲线**——在 8 B 时总未命中率高达约 $10.2\%$（主要由约 $6\%$ 的真共享和约 $3.5\%$ 的冷未命中构成）；随着缓存行增大到 64 B，空间局部性使冷未命中与真共享成倍下降，总未命中率降至谷底约 $2.1\%$；但继续增大至 128 B 和 256 B 时，浅灰色的**伪共享未命中急剧爆发**，将总未命中率重新推高至约 $3.5\%$（128 B）与 $5.0\%$（256 B，其中伪共享独占约 $4.5\%$）。

**底部注释与图片来源**：

- `* 注：由于纵轴刻度量级差异悬殊，我将结果拆分到了两张图中展示。`（*Note: I separated the results into two graphs because of different Y-axis scales*）
- 图片来源：`Figure credit: Culler, Singh, and Gupta`。

> 注脚：CMU 15-418/618, Fall 2024。

---

## 八、基于目录的可扩展缓存一致性协议（Slides 21–24）

### Slide 21 · 监听协议与目录协议的全面对比

![Slide 21：实现缓存一致性——监听协议与目录协议的机制与优缺点对比](/assets/slides/revision_exam1/slide-21.jpg)

**实现缓存一致性（Implementing cache coherence）**

**基于失效的协议核心思想**：在向某个缓存行写入数据之前，先获取该缓存行的**独占访问权**（*Main idea of invalidation-based protocols: before writing to a cache line, obtain exclusive access to it*）。

**监听（SNOOPING）与目录（DIRECTORIES）对比**：

| 协议类别 | 核心工作机制 | 优点（Good） | 缺点（Bad） |
| :--- | :--- | :--- | :--- |
| **监听（SNOOPING）** | 每个缓存将其缓存未命中**广播**（broadcasts）给所有其他缓存，并等待其他缓存响应后再继续执行。 | 设计简单，延迟低（simple, low latency）。 | 广播流量限制了系统的可扩展性（broadcast traffic limits scalability）。 |
| **目录（DIRECTORIES）** | 关于缓存行所在位置与共享者数量的信息保存在一个集中式（逻辑统一）位置。发生未命中时，请求方缓存查询目录以找出共享者，并使用**点对点**（point-to-point）消息与这些节点通信。目录本身存在多种实现方式。 | 一致性通信流量仅随共享者数量扩展，而共享者数量通常很少（coherence traffic scales with number of sharers, and number of sharers is usually low）。 | 复杂度更高、引入目录存储开销，且更长的关键路径带来了额外延迟（higher complexity, overhead of directory storage, additional latency due to longer critical path）。 |

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 22 · 极简目录结构：全位向量映射方案

![Slide 22：极简全位向量目录结构——存在位、脏位与主存缓存行一一映射示意图](/assets/slides/revision_exam1/slide-22.jpg)

**一个非常简单的目录（A very simple directory）**

**硬件节点架构图解**：

- 右上方为单个处理器节点（`Processor`），内嵌私有本地缓存（`Local Cache`），通过一条垂直节点总线向下依次连接本地**目录（`Directory`）**、本地**主存（`Memory`）**，并最终接入底部的**可扩展互连网络（`Scalable Interconnect`）**。
- **主存与目录的一一映射**：
  - `Memory` 模块中由虚线分隔出的每一条横条表示**一条主存缓存行**（*One cache line of memory*）；
  - `Directory` 模块中与之对应的每一条横条表示**每条主存缓存行对应一条目录表项**（*One directory entry per cache line of memory*）。
- **单条目录表项的位域组成**（图中放大标出首条目录项）：
  - **1 个脏位（Dirty bit）**：最左侧独立方格，用于指示该缓存行当前是否在某一个处理器的缓存中处于脏（已修改）状态（*indicates line is dirty in one of the processors' caches*）。
  - **$P$ 个存在位（$P$ presence bits）**：右侧连续排列的位向量（图中绘出 8 个方格示意），逐位指示处理器 $P$ 的本地缓存中当前是否存有该缓存行（*indicate whether processor $P$ has line in its cache*）。

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 23 · 目录协议示例 3：写未命中点对点消息流

![Slide 23：目录协议示例 3——处理器 P0 写未命中时经由目录与 P1、P2 完成失效确认的 4 步点对点消息流](/assets/slides/revision_exam1/slide-23.jpg)

**示例 3：写未命中（Example 3: write miss）**

**场景设定**：处理器 0（`Processor 0`）对某内存地址发起写操作——该缓存行当前是干净的（clean），但同时驻留在 `P1` 和 `P2` 的本地缓存中（*Write to memory by processor 0: line is clean, but resident in P1's and P2's caches*）。

**三节点交互架构图解**：

图中展示三个节点（`Processor 0`、`Processor 1`、`Processor 2`），各自包含 `Local Cache`、`Directory` 与 `Memory`，经由底部的 `Scalable Interconnect` 互联。该目标内存行的主目录位于 **Processor 1 的 Directory 模块**中。图中以红色编号箭头清晰标出全部 4 步点对点通信流程：

1. **步骤 1（Request）**：`write miss msg`——`P0` 向主目录所在节点（`P1` 的 `Directory`）发送写未命中请求消息。
2. **步骤 2（Response）**：`sharer ids + data`——`P1` 的 `Directory` 查表获知当前共享者为 `P1` 和 `P2`，向 `P0` 返回共享者编号列表及缓存行数据；同时目录将该表项更新（图中该目录项的脏位及 `P0` 对应的存在位被标红，且 `P0` 的 `Local Cache` 底部蓝色高亮表示数据已装入）。
3. **步骤 3（Request）**：`invalidate (2 msgs)`——`P0` 根据收到的共享者列表，分别向 `P1` 和 `P2` 的本地缓存各发送一条点对点失效请求消息（共 2 条消息）。
4. **步骤 4a / 4b（Response）**：
   - `4a. Response: ack from P2`——`P2` 使本地副本失效并向 `P0` 返回失效确认消息；
   - `4b. Response: ack from P1`——`P1` 使本地副本失效并向 `P0` 返回失效确认消息（两条确认消息异步并发返回，到达顺序不固定）。

**底部完成条件**：在收到来自 `P1` 和 `P2` 的**全部两条失效确认**（invalidation acks）之后，`P0` 才能正式执行写操作（*After receiving both invalidation acks, P0 can perform write*）。

> 注脚：CMU 15-418/618, Fall 2024。

### Slide 24 · 降低目录存储开销的优化与替代方案

![Slide 24：降低目录存储开销——全位向量优化与有限指针、稀疏目录替代方案](/assets/slides/revision_exam1/slide-24.jpg)

**降低目录的存储开销（Reducing storage overhead of directory）**

全位向量目录的存储开销与内存总缓存行数 $M$ 以及处理器数量 $P$ 的乘积相关（$O(M \times P)$）。讲义从两个维度总结优化路径：

**一、针对全位向量方案的优化（Optimizations on full-bit vector scheme）**

- **增大缓存行大小（减小 $M$ 项）**（*Increase cache line size, reduce $M$ term*）：
  - **思考题**：这种方法可能带来哪些问题？（提示：回顾上一讲中的未命中率曲线图，即 Slide 20。）（*What are possible problems with this approach? consider graphs from last lecture*）
  - 关联提示：过大的缓存行虽能减少目录表项总数 $M$，但会显著加剧伪共享（如 Radix Sort 在 128–256 B 时未命中率急剧恶化）并浪费带宽。
- **将多个处理器分组为一个单一目录「节点」（减小 $P$ 项）**（*Group multiple processors into a single directory "node", reduce $P$ term*）：
  - 目录只需为每个节点保留 1 个目录存在位，而不必为每个处理器保留 1 个存在位（*Need only one directory bit per node, not one bit per processor*）；
  - **层级化设计（Hierarchical）**：可以在节点内部的处理器之间采用**监听协议**（snooping protocol）维护缓存一致性，在节点之间采用**目录协议**（directory）维护跨节点一致性。

**二、两种替代目录方案（We will now discuss two alternative schemes）**

- **有限指针方案（Limited pointer schemes）**：旨在减小与处理器数量 $P$ 相关的存储项（*reduce $P$*）；
- **稀疏目录（Sparse directories）**：利用绝大多数主存缓存行并未被任何处理器缓存的稀疏特性，大幅缩减目录表项规模（详见 [可扩展缓存一致性——基于目录的协议](../11_directorycoherence/)）。

> 注脚：CMU 15-418/618, Fall 2024。
