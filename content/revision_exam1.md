本文完整翻译并整理 CMU 15-418 / 15-618 期中考试复习讲义（`revision_exam1.pdf`，共 24 页幻灯片）。内容覆盖期中考试范围与题型说明、ISPC 数据并行与交错/分块任务分配、CUDA 编程模型与同步原语、共享地址空间与消息传递二维网格求解器、静态/半静态/动态任务调度与分布式工作队列、缓存一致性形式化定义与监听协议（MSI 状态机、执行轨迹与缓存包容性）、伪共享与缓存行大小对未命中率的影响，以及基于目录的可扩展缓存一致性协议与存储开销优化。

## 1. 期中考试安排与题型说明（Slide 1）

- **考试形式**：闭卷，不允许携带笔记（Closed book, closed notes）。
- **试卷规格**：A4 纸张。
- **考查范围**：涵盖截至「基于监听的多处理器设计（Snooping-Based Multiprocessor Design）」一讲为止的全部课程内容。
- **作答工具**：必须使用蓝色或黑色水笔/圆珠笔（不得使用铅笔或其他颜色的笔）。
- **典型题型**：
  - 简答题（Short answer）；
  - 带原因解释的选择题（Multiple choice with explanations）。

---

## 2. ISPC 中的 `sin(x)` 与任务分配模式（Slides 2–3）

### 2.1 版本 1：数组元素到程序实例的「交错式（Interleaved）」分配（Slide 2）

**ISPC 代码：`sinx.ispc`**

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

**C++ 主机调用代码：`main.cpp`**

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

**ISPC 核心关键字说明**：

- `programCount`：当前执行组（gang）中同时执行的程序实例数量（属于 `uniform` 值）。
- `programIndex`：当前程序实例在执行组（gang）中的编号（属于非统一值，即 `varying` 值）。
- `uniform`：类型修饰符，表示执行组中所有程序实例对该变量持有相同的值。使用 `uniform` **纯粹是一项性能优化措施，而非保证程序正确性所必需的**。

### 2.2 版本 2：数组元素到程序实例的「分块式（Blocked）」分配（Slide 3）

**ISPC 代码：`sinx.ispc`**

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

> **译注**：上段代码中第 21 行的 `denom *= (j+3) * (j+4);` 与第 19 行末尾的分号省略均忠实保留自原讲义幻灯片；按泰勒级数阶乘递推，此处与 Slide 2 一致应为 `denom *= (2*j+2) * (2*j+3);`。

**C++ 主机调用代码：`main.cpp`**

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

---

## 3. CUDA 线程层次、基本语法与同步原语（Slides 4–6）

### 3.1 网格（Grid）、线程块（Block）与线程（Thread）（Slide 4）

- `gridDim`：网格（Grid）的维度尺寸。
- `blockIdx`：当前线程块（Block）在网格中的索引。
- `blockDim`：线程块（Block）的维度尺寸。
- `threadIdx`：当前线程（Thread）在所属线程块中的索引。

**核心思考题**：为什么 CUDA 中没有 `gridIdx` 和 `threadDim`？（*Why not have `gridIdx` and `threadDim`?*）

### 3.2 基本 CUDA 语法（Slide 5）

![Slide 5：基本 CUDA 语法——主机端（Host）串行启动 6 个 4×3 线程块（共 72 个线程）以及设备端（Device）SPMD 核函数 matrixAdd 的全局索引映射](/assets/images/revision_exam1_s05.png)

**主机（Host）端代码**：运行在 CPU 上的常规应用线程，作为普通 C/C++ 应用程序的一部分串行执行。通过批量启动大量 CUDA 线程（即「启动一个 CUDA 线程块网格」），当网格中所有线程终止后，核函数调用（语义上）返回。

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

**设备（Device）端代码**：核函数按 SPMD（单程序多数据）方式在 GPU 上执行（`__global__` 修饰符声明一个 CUDA 核函数）。每个线程根据其在线程块中的位置（`threadIdx`）以及该线程块在网格中的位置（`blockIdx`）计算出全局网格线程编号：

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

### 3.3 CUDA 同步原语（Slide 6）

- **`__syncthreads()`**
  - 屏障（Barrier）：等待当前线程块（Block）内的所有线程全部到达该执行点后再继续执行。
- **原子操作（Atomic operations）**
  - 例如：`float atomicAdd(float* addr, float amount)`。
  - 同时支持作用于全局内存（global memory）和共享内存（shared memory）中的变量。
- **主机/设备同步（Host/device synchronization）**
  - 在核函数返回时，存在跨网格内所有线程的隐式屏障（Implicit barrier）。

---

## 4. 共享地址空间与消息传递网格求解器（Slides 7–8）

### 4.1 共享地址空间求解器（SPMD 执行模型）（Slide 7）

以下网格求解器示例源自 Culler、Singh 与 Gupta 教材。通过先在本地累加每个工作线程的局部和 `myDiff`，并在整轮迭代结束后再全局归约到共享变量 `diff`，从而显著提升性能——此时每个线程每轮迭代只需加锁一次，而不是在每次 `(i, j)` 内层循环迭代中都加锁。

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
           myDiff += abs(A[i,j] - prev));   // compute per worker partial sum
     }
     lock(myLock);                          // Now only lock once per thread,
     diff += myDiff;                        // not once per (i,j) loop iteration!
     unlock(myLock);
     barrier(myBarrier, NUM_PROCESSORS);
     if (diff/(n*n) < TOLERANCE)            // check convergence, all threads get same answer
         done = true;
     barrier(myBarrier, NUM_PROCESSORS);
   }
}
```

### 4.2 消息传递求解器（Slide 8）

以下伪代码同样源自 Culler、Singh 与 Gupta 教材。其整体结构与共享地址空间求解器相似，但所有进程间通信现在都以显式的消息发送（`send`）和接收（`recv`）呈现：

1. 向「相邻线程」发送并接收边界幽灵行（ghost rows）；
2. 执行网格计算（与共享地址空间版本的求解器完全一致）；
3. 所有非 0 号线程将本地 `my_diff` 发送给线程 0；
4. 线程 0 汇总计算全局 `diff`、评估收敛终止条件，并将 `done` 结果广播发回所有其他线程。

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
    // Send and receive ghost rows to "neighbor threads"
    if (tid != 0)
       send(&localA[1,0], sizeof(float)*(N+2), tid-1, MSG_ID_ROW);
    if (tid != get_num_threads()-1)
       send(&localA[rows_per_thread,0], sizeof(float)*(N+2), tid+1, MSG_ID_ROW);

    if (tid != 0)
       recv(&localA[0,0], sizeof(float)*(N+2), tid-1, MSG_ID_ROW);
    if (tid != get_num_threads()-1)
       recv(&localA[rows_per_thread+1,0], sizeof(float)*(N+2), tid+1, MSG_ID_ROW);

    // Perform computation (just like in shared address space version of solver)
    for (int i=1; i<rows_per_thread+1; i++) {
       for (int j=1; j<n+1; j++) {
         float prev = localA[i,j];
         localA[i,j] = 0.2 * (localA[i-1,j] + localA[i,j] + localA[i+1,j] +
                              localA[i,j-1] + localA[i,j+1]);
       my_diff += fabs(localA[i,j] - prev);
     }
  }
  // All threads send local my_diff to thread 0
  if (tid != 0) {
     send(&mydiff, sizeof(float), 0, MSG_ID_DIFF);
     recv(&done, sizeof(bool), 0, MSG_ID_DONE);
  } else {
     // Thread 0 computes global diff, evaluates termination predicate
     // and sends result back to all other threads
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

> **译注**：上述伪代码原样保留了原幻灯片中的书写细节（包括 `n+1`、`mydiff`、`MSD_ID_DONE` 以及 `i < get_num_threads()-1` 漏掉最后一个线程的边界笔误，具体死锁风险与修正见精学版解析）。

---

## 5. 任务分配策略、粒度控制与分布式工作队列（Slides 9–13）

### 5.1 静态分配（Static Assignment）（Slide 9）

- 工作到线程的分配关系在执行前预先确定：
  - 不一定在编译期确定（分配算法可以依赖输入数据规模、线程数量等运行时参数）。
- 回顾网格求解器示例：为每个线程（工作单元）分配相等数量的网格单元（工作量）：
  - 课程中讨论了两种静态分配策略：**分块式（blocked）**与**交错式（interleaved）**。
- 静态分配的优良性质：实现简单、运行时开销几乎为零（在此示例中，实现分配所需的额外计算仅是一些简单的索引算术）。

### 5.2 「半静态（Semi-static）」分配（Slide 10）

![Slide 10：「半静态」分配示意图——左侧展示粒子模拟中随粒子移动周期性调整的四叉树空间划分，右侧展示自适应网格（Adaptive Mesh）按颜色标识分配给不同处理器的子区域](/assets/images/revision_exam1_s10.png)

- **核心前提**：任务开销在近期未来是可预测的——核心思想是**近期过去的计算开销能够很好地预测近期未来的开销**。
- **执行机制**：应用程序周期性地对自身进行性能剖析（profiling），并据此重新调整任务分配——在两次重调整的时间间隔内，分配方案保持「静态」。
- **典型应用场景**：
  - **粒子模拟（Particle simulation）**：随着粒子在模拟过程中移动，重新分配粒子所属区域（若粒子运动缓慢，则无需频繁重新分配）。
  - **自适应网格（Adaptive mesh）**：随着物体运动或绕流场变化，网格结构会随之调整，但变化速度较慢（图中不同颜色代表将网格不同部分分配给不同处理器；图片来源：`http://typhon.sourceforge.net/spip/spip.php?article22`）。

### 5.3 动态分配（Dynamic Assignment）（Slide 11）

当任务的执行时间或任务总数不可预测时，程序在运行时动态决定任务分配，以确保计算负载均匀分布。

**串行程序（相互独立的循环迭代）**：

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

**并行程序（多线程 SPMD 执行，共享地址空间模型）**：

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

> 幻灯片底部标注：上述加锁递增共享计数器段落可替换为原子指令 `atomic_incr(counter);`。

### 5.4 增大任务粒度（Increasing Task Granularity）（Slide 12）

通过粗粒度划分（此处令 1 个「任务」包含 `GRANULARITY = 10` 个数组元素），临界区进入次数减少为原来的 $1/10$，显著降低了同步开销，使单次任务执行时间（Time in task 0）远大于临界区占用时间（Time in critical section）。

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

### 5.5 分布式工作队列（Distributed Work Queues）（Slide 13）

每个线程（$T_1, T_2, T_3, T_4$）维护各自的本地工作队列，并支持在本地队列为空时从其他线程队列窃取任务：

- **降低同步开销**：高昂的同步与通信开销仅发生在**窃取（stealing）**时刻，而并非每次线程领取新任务时都发生；窃取仅在为了维持良好负载均衡所必需时才触发。
- **提升数据局部性**：在常见情况下，线程直接处理自己创建的任务，带来良好的**生产者-消费者局部性（producer-consumer locality）**。
- **关键实现挑战**：
  1. 向谁窃取？（Who to steal from?）
  2. 每次窃取多少任务？（How much to steal?）
  3. 如何检测整个程序已终止？（How to detect program termination?）
  4. 如何在保证互斥正确性的前提下，确保本地队列访问足够高效？（Ensuring local queue access is fast while preserving mutual exclusion）

---

## 6. 缓存一致性、监听协议与包容性（Slides 14–18）

### 6.1 缓存一致性的定义与三大条件（Slide 14）

**为什么需要缓存一致性（Cache coherence）？**
通俗地说，当两个处理器同时读写某个共享变量时，我们希望共享内存表现出符合「直觉」的行为：在另一个处理器写入某变量之后再读取它，应当返回新写入的值（尽管多核缓存导致了数据副本的复制）。

**一致性地址空间（Coherent address space）的三项严格要求**：

1. **条件 1 — 程序顺序（Program order）**：处理器 $P$ 对地址 $X$ 执行写操作之后，紧接着由同一个处理器 $P$ 对地址 $X$ 执行读操作，应当返回 $P$ 刚写入的值（假设期间没有其他处理器写过 $X$）。这与单处理器系统的预期一致。
2. **条件 2 — 写传播（Write propagation）**：一个处理器对地址 $X$ 的读操作若发生在另一处理器对 $X$ 的写操作之后，且两者在时间上相隔足够远（假设期间没有其他对 $X$ 的写操作），则该读操作应当返回被写入的值。即写操作的消息最终必须传播到其他处理器。**注意：一致性定义并未规定写操作在何时被精确传播。**
3. **条件 3 — 写序列化（Write serialization）**：对同一内存地址的所有写操作必须是串行化（全局有序）的；任意两个处理器对同一地址发起的两次写操作，必须被所有处理器以相同的顺序观测到。（例如：如果向地址 $X$ 先写入 $1$ 再写入 $2$，则任何处理器都不应先观测到 $2$ 再观测到 $1$。）

### 6.2 监听（Snooping）协议与写失效机制（Slide 15）

**基于失效（Invalidation-based）协议的核心思想**：在向某个缓存行写入数据之前，处理器必须先获得该缓存行的**独占访问权（exclusive access）**。

**监听（Snooping）机制**：
- 每个缓存控制器将自身的缓存未命中（cache misses）广播到所有其他缓存，并等待其他缓存作出响应后再继续执行。
- **优点**：实现简单，延迟低。
- **缺点**：总线广播流量限制了系统的可扩展性。

### 6.3 MSI 状态转换图（Slide 16）

MSI 协议包含三个稳定状态：**I（Invalid，无效）**、**S（Shared，共享）**、**M（Modified，已修改/独占脏）**。图中边标签记作 `A / B`，含义为：当缓存控制器观测到事件 `A` 时，采取动作 `B`（`--` 表示无需发起总线动作）。事件分为两类：**处理器发起的事务**（`PrRd` 处理器读、`PrWr` 处理器写）与**总线广播发起的事务**（`BusRd` 总线读请求、`BusRdX` 总线独占读/写失效请求）。

| 当前状态 | 触发事件（A） | 动作（B） | 下一状态 | 事务类型 |
| :--- | :--- | :--- | :--- | :--- |
| **I (Invalid)** | `PrRd` | `BusRd` | **S (Shared)** | 处理器发起 |
| **I (Invalid)** | `PrWr` | `BusRdX` | **M (Modified)** | 处理器发起 |
| **S (Shared)** | `PrRd` | `--` | **S (Shared)** | 处理器发起 |
| **S (Shared)** | `PrWr` | `BusRdX` | **M (Modified)** | 处理器发起 |
| **S (Shared)** | `BusRd` | `--` | **S (Shared)** | 总线广播 |
| **S (Shared)** | `BusRdX` | `--` | **I (Invalid)** | 总线广播 |
| **M (Modified)** | `PrRd` | `--` | **M (Modified)** | 处理器发起 |
| **M (Modified)** | `PrWr` | `--` | **M (Modified)** | 处理器发起 |
| **M (Modified)** | `BusRd` | `flush` | **S (Shared)** | 总线广播 |
| **M (Modified)** | `BusRdX` | `flush` | **I (Invalid)** | 总线广播 |

### 6.4 MSI 执行轨迹示例（Assignment 2, Problem 3）（Slide 17）

假设执行开始时内存地址 `X` 和 `Y` 的初始值均为 `0`（位于不同缓存行），且两个处理器 `P0`、`P1` 的本地缓存初始均为空（状态 `I`）。以下为完整的 MSI 状态与数值演进表：

| 执行动作（Action） | P0 缓存中的 X | P0 缓存中的 Y | P1 缓存中的 X | P1 缓存中的 Y |
| :--- | :---: | :---: | :---: | :---: |
| **Initial** | I | I | I | I |
| `P0: LD X` | **S/0** | I | I | I |
| `P1: LD X` | S/0 | I | **S/0** | I |
| `P0: ST X ← 1` | **M/1** | I | **I** | I |
| `P0: ST X ← 2` | **M/2** | I | I | I |
| `P1: ST X ← 3` | **I** | I | **M/3** | I |
| `P1: LD X` | I | I | **M/3** | I |
| `P0: LD X` | **S/3** | I | **S/3** | I |
| `P0: ST X ← 4` | **M/4** | I | **I** | I |
| `P1: LD X` | **S/4** | I | **S/4** | I |
| `P0: LD Y` | S/4 | **S/0** | S/4 | I |
| `P0: ST Y ← 1` | S/4 | **M/1** | S/4 | I |
| `P1: ST Y ← 2` | S/4 | **I** | S/4 | **M/2** |

### 6.5 缓存的包容性（Inclusion Property of Caches）（Slide 18）

- **包容性定义**：更靠近处理器的缓存中的所有缓存行，必然也同时存在于更远离处理器的缓存中。
  - 例如：L1 缓存的内容是 L2 缓存内容的子集（$\text{L1} \subseteq \text{L2}$）。
  - 因此，所有与 L1 相关的总线事务必然也与 L2 相关，从而**只需让 L2 监听互连总线即可**，大幅减轻 L1 的监听带宽压力。
- **拥有态的包容约束**：若某缓存行在 L1 中处于拥有/脏状态（MSI/MESI 中的 `M` 态），则它在 L2 中也必须处于拥有状态。
  - 这使得 L2 无需向 L1 发起查询，即可直接判定某条总线事务是否请求了 L1 中已被修改的缓存行。

---

## 7. 人为通信、伪共享与缓存行大小的影响（Slides 19–20）

### 7.1 人为通信（Artifactual）与固有通信（Inherent）及伪共享（Slide 19）

在双处理器 `P1`、`P2` 场景下，假设数据划分使得每个处理器只读写各自归属的本地数据：
- **固有通信（Inherent communication）**：算法本身为了完成计算所必须跨越处理器边界交换的数据；在此例中，各自只访问本地数据，固有通信量为零。
- **人为通信（Artifactual communication）——伪共享（False sharing）**：当属于 `P1` 的本地数据与属于 `P2` 的本地数据恰好落在**同一个缓存行（Cache line）**内时，由于缓存一致性协议以整个缓存行为粒度进行写失效，两个处理器交替写入各自不相干的变量仍会导致该缓存行在两个核之间反复失效与传输。

### 7.2 缓存行大小对未命中率的影响（Slide 20）

![Slide 20：1 MB 缓存仿真中缓存行大小（8、16、32、64、128、256 字节）对四类典型并行应用（Barnes-Hut、Radiosity、Ocean Sim、Radix Sort）未命中率及五类未命中占比的影响](/assets/images/revision_exam1_s20.png)

上图展示了基于 1 MB 缓存对四个典型并行应用进行仿真的未命中率分解结果（图表来源：Culler、Singh 与 Gupta；由于纵轴刻度范围差异较大，左图为 $0\%\text{--}0.6\%$，右图为 $0\%\text{--}12\%$，故拆分为两张图展示）：

- **横轴**：缓存行大小（Cache Line Size），分别为 `8`、`16`、`32`、`64`、`128`、`256` 字节。
- **纵轴**：缓存未命中率（Miss Rate %），自下而上堆叠分解为五类未命中：
  1. **Cold**（冷启动/强制未命中）；
  2. **Capacity/Conflict**（容量/冲突未命中）；
  3. **True sharing**（真共享一致性未命中）；
  4. **False sharing**（伪共享一致性未命中）；
  5. **Upgrade**（升级未命中，如从 `S` 态写升级到 `M` 态）。
- **四类测试应用**：Barnes-Hut、Radiosity（左图，低未命中率区间），以及 Ocean Sim、Radix Sort（右图，高未命中率区间）。

---

## 8. 基于目录的可扩展缓存一致性协议（Slides 21–24）

### 8.1 监听协议与目录协议对比（Slide 21）

两者均属于基于失效（Invalidation-based）的协议，核心思想均为在写入缓存行之前先获取独占访问权：

| 机制 | 工作方式 | 优点 | 缺点 |
| :--- | :--- | :--- | :--- |
| **监听（Snooping）** | 每个缓存将未命中广播给所有其他缓存，并等待所有其他缓存响应后再继续执行。 | 简单，延迟低。 | 广播流量限制了系统的可扩展性。 |
| **目录（Directories）** | 缓存行的位置与共享者数量等信息保存在集中式（逻辑上按地址分布）的目录中。发生未命中时，请求方查询目录以找到共享者，并通过点对点消息与这些节点通信（目录存在多种硬件实现方式）。 | 一致性流量仅随共享者数量扩展，而共享者数量通常较少。 | 实现复杂度更高，存在目录存储开销，且更长的关键路径引入了额外延迟。 |

### 8.2 极简目录结构：全位向量方案（Slide 22）

在基于可扩展互连网络（Scalable Interconnect）的多处理器系统中，每个节点包含处理器（Processor）、本地缓存（Local Cache）、目录（Directory）与本地内存（Memory）：

- **映射粒度**：主存中的每一条缓存行（One cache line of memory）都对应一条目录表项（One directory entry per cache line of memory）。
- **目录表项字段**：
  - **$P$ 个存在位（$P$ presence bits）**：逐位指示处理器 $P$ 的本地缓存中当前是否存有该缓存行；
  - **1 个脏位（Dirty bit）**：指示该缓存行当前是否在某一个处理器的缓存中处于脏（已修改）状态。

### 8.3 目录协议示例 3：写未命中（Write Miss）（Slide 23）

![Slide 23：基于目录协议的写未命中（示例 3）点对点消息流——处理器 P0 写入驻留于 P1 和 P2 缓存中的干净缓存行，经历 4 步请求与失效确认后方可执行写入](/assets/images/revision_exam1_s23.png)

**场景设定**：处理器 `P0` 对某内存地址发起写操作发生写未命中；该缓存行当前为干净态（clean），但同时驻留在 `P1` 和 `P2` 的本地缓存中（图中该地址对应的主目录位于节点 1 的 Directory 模块）。

**完整点对点消息流程**：
1. **步骤 1（Request）**：`P0` 向该缓存行对应的主目录发送写未命中请求消息（`write miss msg`）。
2. **步骤 2（Response）**：主目录向 `P0` 返回共享者编号列表及缓存行数据（`sharer ids + data`）。
3. **步骤 3（Request）**：`P0` 根据共享者列表，向 `P1` 和 `P2` 分别发送点对点失效请求消息（`invalidate`，共 2 条消息）。
4. **步骤 4a / 4b（Response）**：`P2` 向 `P0` 返回失效确认消息（`ack from P2`），`P1` 向 `P0` 返回失效确认消息（`ack from P1`）。
- **完成条件**：只有在收到来自 `P1` 和 `P2` 的**全部两条失效确认（invalidation acks）**之后，`P0` 才能正式执行写操作。

### 8.4 降低目录存储开销的优化方案（Slide 24）

全位向量（Full-bit vector）目录的存储开销与内存缓存行总数 $M$ 及处理器数 $P$ 均成正比。讲义提出以下优化思路：

- **针对全位向量方案的直接优化**：
  1. **增大缓存行大小（减小 $M$ 项）**：
     - **思考题**：这种方法可能带来哪些问题？（提示：结合上一讲中缓存行大小对未命中率影响的曲线图进行思考。）
  2. **将多个处理器分组为一个目录「节点」（减小 $P$ 项）**：
     - 目录只需为每个「节点」保存 1 个存在位，而不是为每个处理器保存 1 个存在位；
     - **层级化协议（Hierarchical）**：可在节点内部采用监听协议（snooping）维护处理器间的一致性，在节点之间采用目录协议（directory）维护跨节点一致性。
- **两种替代目录设计方案**：
  1. **有限指针方案（Limited pointer schemes）**：旨在减小与处理器数 $P$ 相关的存储项；
  2. **稀疏目录（Sparse directories）**：利用绝大多数内存行并未被任何缓存持有的特征压缩目录规模。
