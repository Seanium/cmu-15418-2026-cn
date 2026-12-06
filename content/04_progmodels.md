本讲（CMU 15-418/15-618 Fall 2026，原课件标注为 Lecture 3，课程体系编号 Lecture 04）聚焦并行计算中最核心的概念分界：**并行编程抽象（Parallel Programming Abstractions）与其底层硬件/软件实现（HW/SW Implementations）**。前半部分以 Intel SPMD 编译器（ISPC）为切入点，系统剖析 SPMD 抽象如何映射到单核 SIMD 向量指令、交错分配与分块分配对访存指令的影响，以及 `foreach`、`uniform`/`varying`、`reduce_add` 与 `task` 的语义边界；后半部分从系统分层视角对比三大通信抽象模型——**共享地址空间（Shared Address Space）**、**消息传递（Message Passing）**与**数据并行（Data-Parallel）**——并结合 SMP/NUMA、MPI 集群及 Roadrunner、El Capitan 等异构超算实例阐明“模型与硬件的多对多映射关系”，最后回归多核超标量 SIMD/SMT 处理器微架构与操作系统线程调度映射。

## 1. 核心主题：抽象与实现的边界（Slides 1–2）

本讲贯穿全课程的一条核心原则是严格区分**抽象（Abstraction）**与**实现（Implementation）**：

- **抽象（编程模型）**：向程序员暴露的语义契约与心智模型，定义了程序如何组织并行计算与通信。
- **实现（编译器、运行时、操作系统与硬件）**：在物理处理器、缓存层级与互连网络上承载该抽象的具体机制。

在学习并行计算机体系结构与并行编程时，**将抽象与实现混为一谈是最常见的混淆根源**。同一种编程抽象可以对应多种截然不同的底层实现，而同一套硬件也可以支撑多种上层编程模型。

---

## 2. 实例剖析：使用 ISPC 编程（Slides 3–19）

### 2.1 ISPC 简介与 `sinx` 串行基准（Slides 3–5）

**ISPC（Intel SPMD Program Compiler）** 是一种面向 **SPMD（Single Program, Multiple Data，单程序多数据）** 编程模型的编译器（项目主页：`http://ispc.github.com/`）。

回顾上一讲的示例程序：利用泰勒级数展开

$$\sin(x) = x - \frac{x^3}{3!} + \frac{x^5}{5!} - \frac{x^7}{7!} + \cdots$$

对包含 $N$ 个单精度浮点数的数组逐元素计算 $\sin(x)$。标准串行 C/C++ 实现如下：

```cpp
void sinx(int N, int terms, float* x, float* result) 
{ 
   for (int i=0; i<N; i++) 
   { 
    float value = x[i]; 
    float numer = x[i] * x[i] * x[i]; 
    int denom = 6;  // 3! 
    int sign = -1; 
    for (int j=1; j<=terms; j++) 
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

### 2.2 ISPC 中的 `sinx` 与 SPMD 编程抽象（Slides 6–8）

在 ISPC 中，宿主 C++ 代码（`main.cpp`）调用由 ISPC 导出的函数（`sinx.ispc`）：

```cpp
// C++ code: main.cpp
#include "sinx_ispc.h" 
int N = 1024; 
int terms = 5; 
float* x = new float[N]; 
float* result = new float[N]; 
// initialize x here 
// execute ISPC code 
sinx(N, terms, x, result);
```

```c
// ISPC code: sinx.ispc (Interleaved assignment)
export void sinx( 
   uniform int N, 
   uniform int terms, 
   uniform float* x, 
   uniform float* result) 
{ 
   // assume N % programCount = 0 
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

（注：原课件代码中 `value += sign * numer / denom` 行末省略了分号，此处保留原文。）

**ISPC 的 SPMD 编程抽象语义（Slides 6–7）**：

1. 宿主 C++ 代码处于串行执行状态；
2. 调用 ISPC 导出函数 `sinx()` 时，系统派生出一组被称为 **“Gang（实例组）”** 的 ISPC **程序实例（Program Instances）**（例如图示中 `programCount = 8`，即 1 到 8 共 8 个实例）；
3. Gang 中的所有程序实例**并发执行**相同的 ISPC 函数代码；
4. 当 `sinx()` 返回时，Gang 中所有程序实例均已执行完毕，程序恢复宿主 C++ 的串行执行。

**ISPC 核心关键字（Slide 8）**：

| 关键字 | 语义说明 | 类型属性 |
| :--- | :--- | :--- |
| `programCount` | 当前 Gang 中同时执行的程序实例总数 | `uniform` 值（所有实例相同） |
| `programIndex` | 当前程序实例在 Gang 中的唯一编号（$0, 1, \dots, \text{programCount}-1$） | `varying` 值（非一致，各实例不同） |
| `uniform` | 类型修饰符，声明该变量在 Gang 内所有程序实例中具有完全相同的值 | **纯性能优化提示**，非正确性必需 |

默认情况下，ISPC 中未加 `uniform` 修饰的变量均为 **`varying`（各实例独立）** 类型，例如上述代码中的 `idx`、`value`、`numer`。

### 2.3 交错分配与分块分配：SIMD 底层实现剖析（Slides 9–14）

#### ISPC 如何实现 Gang 抽象（Slide 10）

虽然程序员在抽象层面将 Gang 视为多个并发执行的逻辑程序实例，但在底层实现上，**ISPC 编译器利用单核上的 SIMD 向量指令来实现 Gang 抽象**：

- 一个 Gang 中的程序实例数（`programCount`）通常等于目标硬件的 SIMD 宽度（或 SIMD 宽度的小倍数，如 SSE4 的 4-wide 或 AVX 的 8-wide）；
- ISPC 编译器生成包含 SIMD 向量指令的标准目标文件（`.o`）；
- C++ 代码像链接普通 C 目标文件一样与之链接并调用。

#### 版本 1：交错分配（Interleaved Assignment，Slides 8–9, 13）

在前述版本中，外层循环步长为 `programCount`，第 `programIndex` 个实例在第 `i` 轮处理索引 `idx = i + programIndex`。以 `programCount = 4`、数组长度为 16 为例：

| 程序实例 | 分配到的输出数组元素索引 |
| :--- | :--- |
| Instance 0 (`programIndex = 0`) | `0, 4, 8, 12` |
| Instance 1 (`programIndex = 1`) | `1, 5, 9, 13` |
| Instance 2 (`programIndex = 2`) | `2, 6, 10, 14` |
| Instance 3 (`programIndex = 3`) | `3, 7, 11, 15` |

观察按时间步推进的执行调度（Slide 13）：
- `i = 0` 时，4 个实例同时访问元素 `[0, 1, 2, 3]`；
- `i = 4`（第 2 轮）时，4 个实例同时访问元素 `[4, 5, 6, 7]`；
- `i = 8`（第 3 轮）时，访问 `[8, 9, 10, 11]`；
- `i = 12`（第 4 轮）时，访问 `[12, 13, 14, 15]`。

由于同一时刻 4 个程序实例访问的 4 个浮点数值在内存中**完全连续**，语句 `float value = x[idx];` 可由单条高效的**打包向量加载（Packed Load）** SSE/AVX 指令完成（原课件标注为 `_mm_load_ps1` 示意，实际连续向量加载对应 `_mm_load_ps` / `_mm_loadu_ps`）。

#### 版本 2：分块分配（Blocked Assignment，Slides 11–12, 14）

若改用分块分配方式，每个程序实例负责一段连续区间：

```c
// ISPC code: sinx.ispc (Blocked assignment)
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

（注：原课件 Slide 11 中 `denom *= (j+3) * (j+4);` 为笔误，泰勒级数奇次阶乘递推应与 Slide 6 一致为 `denom *= (2*j+2) * (2*j+3);`，此处按原课件逐字保留并注明。）

以 `programCount = 4`、数组长度为 16 为例，各实例负责的数组元素为：
- Instance 0：`0, 1, 2, 3`
- Instance 1：`4, 5, 6, 7`
- Instance 2：`8, 9, 10, 11`
- Instance 3：`12, 13, 14, 15`

但在按时间步同步推进的 SIMD 执行调度中（Slide 14）：
- `i = 0` 时，4 个实例同时访问 `[0, 4, 8, 12]`；
- `i = 1` 时，同时访问 `[1, 5, 9, 13]`；
- `i = 2` 时，同时访问 `[2, 6, 10, 14]`；
- `i = 3` 时，同时访问 `[3, 7, 11, 15]`。

此时 `float value = x[idx];` 在每一拍触及的 4 个内存地址**彼此不连续（跨步访问）**，无法使用单条连续向量加载指令，必须借助 **Gather（聚集加载）** 指令（如 `_mm_i32gather`）。Gather 是一条更复杂、硬件代价显著更高的 SIMD 指令，且直到 2013 年随 AVX2 指令集才引入 x86 处理器。

### 2.4 利用 `foreach` 提升抽象层级（Slides 15–16）

为了避免程序员手动编码迭代映射逻辑，ISPC 提供了核心语言构造 `foreach`：

```c
// ISPC code: sinx.ispc (using foreach)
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
       value += sign * numer / denom 
       numer *= x[i] * x[i]; 
       denom *= (2*j+2) * (2*j+3); 
       sign *= -1; 
      } 
      result[idx] = value; 
   } 
}
```

（注：原课件 Slide 15 末行 `result[idx] = value;` 沿用了前页变量名，语义上应为 `result[i] = value;`。）

**`foreach` 的抽象语义（Slide 15）**：
- `foreach` 声明了一组可并行执行的循环迭代，程序员仅表达：“这些迭代由 Gang 内的程序实例协同完成”；
- 具体将哪些迭代分配给哪个程序实例，完全交由 ISPC 实现决定；
- 当前 ISPC 编译器实现采用**静态交错分配**（从而天然获得连续向量加载优势），但该抽象本身允许未来采用其他分配策略。

**总结：ISPC 的抽象 vs. 实现（Slide 16）**：
- **SPMD 编程模型（抽象）**：程序员在心智模型中将运行一个 Gang 理解为派生 `programCount` 条逻辑指令流（各自拥有不同的 `programIndex`），并据此编写程序。
- **SIMD 实现**：ISPC 编译器生成 SSE4 或 AVX 向量指令来承载 Gang 逻辑，并自动通过**向量通道掩码（Masking Vector Lanes）**将条件控制流映射为向量指令。
- **语义微妙之处**：ISPC 在 SPMD 抽象中混合了 `uniform` 关键字，使得底层 SIMD 实现细节一定程度上透过抽象层显露出来。

### 2.5 ISPC 讨论：求和归约（Sum Reduction，Slides 17–18）

考虑并行计算数组所有元素之和。以下是两种写法对比：

```c
// 版本 1：编译期类型错误！
export uniform float sumall1( 
   uniform int N, 
   uniform float* x) 
{ 
   uniform float sum = 0.0f; 
   foreach (i = 0 ... N) 
   { 
      sum += x[i]; 
   } 
    
   return sum; 
}
```

在 `sumall1` 中，`sum` 的类型为 `uniform float`（所有程序实例共享唯一一份拷贝），而 `x[i]` 是非一致（`varying`）表达式（每个程序实例读取不同的数组元素值）。将 `varying` 值累加到 `uniform` 变量上会导致**编译期类型错误（compile-time type error）**。

正确的 ISPC 实现如下：

```c
// 版本 2：正确的 ISPC 实现
export uniform float sumall2( 
   uniform int N, 
   uniform float* x) 
{ 
   uniform float sum; 
   float partial = 0.0f; 
   foreach (i = 0 ... N) 
   { 
      partial += x[i]; 
   } 
   // from ISPC math library 
   sum = reduce_add(partial); 
    
   return sum; 
}
```

- 每个程序实例在各自的私有 `varying` 变量 `partial` 中累加部分和（**零通信开销**）；
- 循环结束后，通过跨实例通信原语 `reduce_add(partial)` 将各实例的部分和相加，所有实例得到相同的总和（`reduce_add()` 返回 `uniform float`）。

上述 ISPC 代码的执行方式等价于以下手写 C + AVX 内建函数（Intrinsics）实现（Slide 18）：

```c
float sumall2(int N, float* x) { 
  float tmp[8];  // assume 16-byte alignment 
  __mm256 partial = _mm256_broadcast_ss(0.0f); 
  for (int i=0; i<N; i+=8) 
    partial = _mm256_add_ps(partial, _mm256_load_ps(&x[i])); 
  _mm256_store_ps(tmp, partial); 
  float sum = 0.f; 
  for (int i=0; i<8; i++) 
    sum += tmp[i]; 
  return sum; 
}
```

> **自测检验（Slide 18）**：如果你能彻底理解为何上述手写 AVX 实现严格满足 ISPC Gang 抽象的语义，就说明你已经掌握了 ISPC 的核心机制。

### 2.6 ISPC 多核抽象：`task`（Slide 19）

- ISPC 的 **Gang 抽象** 仅通过**单个处理器核心上的 SIMD 指令**实现。
- 因此，前面所有示例代码在 CMU GHC 机房的 4 核处理器上运行时，**都只利用了 4 个核心中的 1 个**。
- 为实现跨多核并行，ISPC 提供了另一层抽象——**`task`（任务）**（通过 `task` 关键字定义、`launch` 派发给多线程运行时调度到多核执行，具体语法由学生延伸阅读）。

---

## 3. 系统分层视图与三大通信抽象（Slides 20–24）

本讲下半部分将视野扩展到整个并行计算栈：
- **三大并行编程模型**：区别在于向程序员呈现的**通信抽象**不同，从而深刻影响程序员构思程序结构的方式；
- **三大机器体系结构**：硬件向底层软件呈现的抽象，通常反映底层硬件实现的能力边界；
- 讨论重点聚焦于**通信与协作（Communication and Cooperation）**的差异。

### 3.1 系统分层：接口、实现、接口……（Slides 21–23）

并行计算系统由多层交替嵌套的“抽象概念—系统接口—具体实现”构成（Slide 21）：

```text
+-------------------------------------------------------------------+
|                     Parallel Applications                         |
+-------------------------------------------------------------------+
|  [编程模型 / 抽象概念]                                              |
|  · 描述并发/并行/独立计算的抽象     · 描述通信的抽象                  |
+-------------------------------------------------------------------+
|  [系统接口] Language or Library Primitives / Mechanisms            |
+-------------------------------------------------------------------+
|  [系统实现] Compiler and/or Parallel Runtime                       |
+-------------------------------------------------------------------+
|  [系统接口] OS System Call API                                     |
+-------------------------------------------------------------------+
|  [系统实现] Operating System                                       |
+-------------------------------------------------------------------+
|  [系统接口] Hardware Architecture (HW/SW Boundary / ISA)           |
+-------------------------------------------------------------------+
|  [系统实现] Micro-architecture (Hardware Implementation)           |
+-------------------------------------------------------------------+
```

**示例 1：使用 Pthreads 表达并行（Slide 22）**
- **编程模型抽象**：线程（Thread，用于表达并发计算）；
- **语言/库接口**：`pthread_create()`；
- **运行时实现**：pthread 库实现；
- **系统接口与 OS**：系统调用 API → 操作系统内核线程管理；
- **硬件接口与微架构**：x86-64 指令集 → 现代多核 CPU。

**示例 2：使用 ISPC 表达并行（Slide 23）**
- **编程模型抽象**：(1) 描述同时执行（真并行，Gang）；(2) 描述独立工作（潜在并行，`foreach`）；
- **语言接口**：ISPC 语言（调用 ISPC 函数、`foreach` 构造）；
- **编译器实现**：ISPC 编译器；
- **OS 支持**：系统调用 API → 操作系统支持；
- **硬件接口与微架构**：x86-64（含 AVX 向量指令）→ **单个 CPU 核心**。
- （注：此分层图仅针对 ISPC Gang 抽象；若引入多核 `task` 原语，则会涉及多线程并行运行时与多核 CPU 调度。）

### 3.2 三大通信抽象模型（Slide 24）

1. **共享地址空间（Shared Address Space）**
2. **消息传递（Message Passing）**
3. **数据并行（Data Parallel）**

---

## 4. 共享地址空间模型（Slides 25–37）

### 4.1 编程抽象：隐式通信与共享同步原语（Slides 25–28）

在共享地址空间模型中，所有线程共同访问同一个逻辑地址空间，通过**读写共享变量**完成通信。以下伪代码（类 C 简写语法）展示了两个线程间的隐式通信与同步（Slides 26–27）：

```c
// 示例 1：通过共享变量读写实现隐式通信（Slide 26）
// Thread 1:
int x = 0; 
spawn_thread(foo, &x); 
x = 1;                // Store to x（通信操作）

// Thread 2:
void foo(int* x) { 
  while (x == 0) {}   // Load from x（通信操作；伪代码省略解引用 *x）
  print x; 
}
```

同步原语（如互斥锁 Lock、信号量 Semaphore）本身也作为共享变量存在于共享地址空间中：

```c
// 示例 2：通过共享锁原语实现互斥（Slide 27）
// Thread 1:
int x = 0; 
Lock my_lock; 
spawn_thread(foo, &x, &my_lock); 
mylock.lock(); 
x++; 
mylock.unlock();

// Thread 2:
void foo(int* x, lock* my_lock) 
{ 
  my_lock->lock(); 
  x++; 
  my_lock->unlock(); 
   
  print x; 
}
```

**共享地址空间抽象特征总结（Slide 28）**：
- **隐式通信**：线程间通信隐含在普通的内存读写指令（Load/Store）之中——线程 1 向 `X` 写入，随后线程 2 读取 `X` 并观测到该更新。
- **同步操作**：通过操作共享的同步原语（如锁、信号量）确保互斥与顺序。
- **与串行编程的自然衔接**：是单核顺序编程模型的自然延伸（本课程此前所有讨论均默认采用共享地址空间）。
- **核心视图**：共享地址空间相当于一块所有线程均可任意读写的全局共享状态表（原课件称为全局公共信息板视角）。

### 4.2 硬件实现 I：对称多处理器（SMP / UMA）（Slides 29–31）

共享地址空间的硬件核心思想是：**任何处理器都可以直接寻址并引用内存中的任意位置**。

#### 对称（共享内存）多处理器（SMP，Slide 29）
- **一致内存访问时间（Uniform Memory Access, UMA）**：对于未缓存（Uncached）的内存地址，所有处理器访问该地址的代价相同（注：缓存机制本身会引入命中与缺失的非一致访存延迟，后续章节展开）。
- **“舞厅式（Dance-hall）”组织结构**：一侧排列所有处理器及其本地缓存，另一侧排列共享内存与 I/O，中间通过互连网络相连。
- **典型互连拓扑**：
  1. **共享总线（Shared Bus）**：所有处理器与内存挂接在同一条总线上；
  2. **多级互连网络（Multi-stage Network）**：通过多级交换节点连接处理器与内存体；
  3. **交叉开关（Crossbar）**：提供处理器与多个内存体之间的全连接无阻塞直连通路。

#### 商用多核处理器实例（Slides 30–31）
- **Intel Core i7（四核）**：片上核心、共享缓存与内存控制器通过**环形总线（Ring Interconnect）**互连；
- **AMD Phenom II（六核）**：六核通过片上互连网络共享内存控制器与主存；
- **SUN Niagara 2（UltraSPARC T2，Slide 31）**：8 个处理器核心通过中央 **Crossbar Switch（交叉开关）** 连接 4 个 L2 Cache 体与 4 个内存控制器。值得注意的是，该芯片中**交叉开关本身占据的硅片面积约等于一个完整处理器核心的面积**，直观体现了全互连开关在核心数增长时的面积扩展瓶颈。

### 4.3 硬件实现 II：非一致内存访问（NUMA）与大规模共享内存系统（Slides 32–37）

#### 非一致内存访问（NUMA，Slides 32–33）

在 NUMA 架构中，**所有处理器仍可访问任意内存位置，但不同处理器访问同一内存地址的代价（延迟和/或带宽）不同**。每个处理器节点拥有自己的本地缓存与本地内存，多个节点通过互连网络相连：

- **维持 UMA 的瓶颈在于可扩展性**：一致访存的优点是代价均匀，但缺点是随着规模扩大，代价会变成**“一致地差（uniformly bad）”**——因为所有内存都被迫推到同样遥远的距离之外。
- **NUMA 设计更具可扩展性**：处理器访问**本地内存**时享有低延迟和高带宽。
- **代价在于增加程序员的性能调优负担**：为了获得高性能，程序员必须显式发掘并利用**数据局部性（Locality）**，尽量使绝大多数访存落在本地内存中。

**现代双路服务器（Dual-Socket）NUMA 示例（Slide 33）**：
- Socket 0 包含 Core 1–4、片上网络、内存控制器 0 及本地内存 0；
- Socket 1 包含 Core 5–8、片上网络、内存控制器 1 及本地内存 1；
- 两个 Socket 之间通过 **AMD HyperTransport** 或 **Intel QuickPath Interconnect（QPI）**（现演进为 UPI/Infinity Fabric）互连。
- 若变量 `X` 分配在 Socket 0 的本地内存中，则 **Core 5–8 访问地址 `X` 的延迟显著高于 Core 1–4**。

#### 大规模硬件实例（Slides 34–36）
- **NVIDIA B200 GPU（2025，Slide 34）**：包含 **144 个流式多处理器（SMs）**，共计 **18,944 个“CUDA 核心”**。
- **SGI Altix UV 1000（Slide 35）**：256 块刀片 × 每刀片 2 颗 CPU × 每颗 CPU 8 核心 = **4,096 核心**，硬件提供单一全局共享地址空间，互连网络采用**胖树（Fat-tree）拓扑**（图片来源：Pittsburgh Supercomputing Center）。
- **劳伦斯利弗莫尔国家实验室（LLNL）El Capitan（Slide 36）**：11,424 节点（CPU + GPU 异构）超级计算机集群，节点内通过高带宽 xGMI3 互连 4 颗 MI300A APU，节点间采用 **Dragonfly（蜻蜓）拓扑** 网络连接。

![CMU 15-418 Slide 36：LLNL El Capitan 11,424 节点超算架构——左侧展示单节点内 4 颗 MI300A APU 间的 2×64 GB/s xGMI3 全互连、PCIe-G4 ESM x16（50 GB/s/方向）直连两张双端口 Cassini 200G Slingshot 网卡及本地存储；右下展示组内全连与组间直连的 Dragonfly 网络拓扑](/assets/images/04_progmodels_s36.png)

#### 共享地址空间模型总结（Slide 37）
- **通信抽象**：线程读写共享变量，操作锁、信号量等同步原语，是单处理器编程的逻辑延伸（但 NUMA 实现要求程序员为性能而推理局部性）。
- **硬件依赖与成本**：高效实现需要强大的硬件支持（任意处理器都能 Load/Store 任意地址）；即便采用 NUMA，跨大规模节点维护全局共享地址空间的硬件代价仍极为高昂——这也是超大型共享内存超级计算机极其昂贵的原因之一。

---

## 5. 消息传递模型（Slides 38–41）

### 5.1 编程抽象：私有地址空间与显式收发（Slides 38–39）

在消息传递模型中（图示改绘自 Culler, Singh, Gupta 经典教材）：
- 每个线程/进程仅在**各自的私有地址空间**内运行（例如 Thread 1 与 Thread 2 各自拥有独立的局部地址空间）；
- 线程之间**唯一的数据交换途径**是通过显式发送和接收消息：
  - **`send(X, 2, my_msg_id)`**：指定待发送的本地缓冲区/变量 `X`、接收方标识 `2` 以及可选的消息标签（tag）`my_msg_id`，将本地 `X` 的内容作为消息发送给线程 2；
  - **`recv(Y, 1, my_msg_id)`**：指定发送方 `1`、用于存放接收数据的本地缓冲区/变量 `Y` 以及可选的消息标签 `my_msg_id`，接收来自线程 1 且标签匹配的消息并存入本地变量 `Y`。

### 5.2 硬件实现与 MPI 集群（Slide 40）

- **主流软件库**：**MPI（Message Passing Interface，消息传递接口）**。
- **硬件需求极低**：底层硬件**无需实现系统级全局 Load/Store**，只需能够通过网络收发消息即可运行消息传递程序。
- **商用集群扩展能力**：可直接用高速网络（如 InfiniBand）将大量商用工作站/服务器互联组成大规模并行机——消息传递正是集群（Cluster）架构的标准编程模型。典型案例包括 **IBM Blue Gene/P 超级计算机**（从单芯片 4 核、计算卡、节点卡、机柜到 72 机柜 1 PF/s、288 TB 内存系统）以及基于 InfiniBand 互联的商用工作站集群。

![CMU 15-418 Slide 40：消息传递模型的硬件实现——左下展示 IBM Blue Gene/P 超级计算机从单芯片（4 处理器、13.6 GF/s）到 72 机柜（1 PF/s、288 TB）的层级扩展；右侧展示基于 InfiniBand 高速互连网络组建的商用工作站集群](/assets/images/04_progmodels_s40.png)

### 5.3 编程模型与硬件机器类型的模糊对应（Slide 41）

必须牢记：**编程模型（抽象）与机器架构（硬件实现）之间并非一一绑定**：

1. **在硬件支持共享地址空间的机器上实现消息传递抽象**（工程中极为常见）：
   - “发送消息”在底层实现为将数据拷贝至消息库缓冲区；
   - “接收消息”实现为从消息库缓冲区将数据拷贝至目标地址。
2. **在硬件不支持全局共享地址空间的分布式机器上实现共享地址空间抽象**（软件分布式共享内存，Software DSM，效率较低）：
   - 利用虚拟内存页表机制，将包含共享变量的内存页标记为无效（Invalid）；
   - 当处理器访问这些地址触发**缺页异常（Page Fault）**时，由缺页处理程序向远端节点发起网络请求取回对应页面。

因此，在分析任何系统时，都要清晰区分两个问题：**程序所采用的编程模型（抽象）是什么？底层硬件实现又是什么？**

---

## 6. 数据并行模型（Slides 42–53）

### 6.1 程序结构约束对比与数据并行演进（Slides 42–44）

不同的编程模型对程序施加了不同程度的结构约束（Slide 43）：
- **共享地址空间**：几乎不施加结构约束——任何线程均可读写任何共享变量。**陷阱**：受底层实现（缓存、NUMA 等）影响，并非所有读写的开销都相同，而这种开销差异**在程序源码中完全不可见**。
- **消息传递**：高度结构化的通信——所有通信都以显式消息收发的形式存在，阅读源码即可清晰识别通信发生的位置。
- **数据并行**：高度刚性的计算结构——程序对数据集合中的不同元素执行相同的函数操作。

**数据并行模型的演进（Slide 44）**：
- **历史形态**：对数组中的每个元素执行完全相同的操作，精准匹配 20 世纪 80 年代 SIMD 超级计算机的硬件能力：
  - **Connection Machine（CM-1、CM-2）**：数千个简单处理器共享单一指令译码单元；
  - **Cray 向量超级计算机**：向量处理器，单条指令 `add(A, B, n)` 即可完成长度为 $n$ 的向量 $A$、$B$ 相加；
  - **Matlab**：向量运算 `C = A + B`（$A$、$B$、$C$ 为等长向量）也是典型代表。
- **现代形态**：通常表现为 SPMD 编程形式 **`map(function, collection)`**：
  - 将 `function` 独立地作用于 `collection` 中的每个元素；
  - `function` 可以是一段相当复杂的逻辑（例如完整循环体）；
  - **`map` 结束处存在隐式同步**（仅当函数已作用于集合中的所有元素后，`map` 才返回）。

### 6.2 ISPC 中的数据并行与隐式集合的局限（Slides 45–47）

#### 示例 1：`absolute_value`（Slide 45）

```cpp
// main C++ code: 
const int N = 1024; 
float* x = new float[N]; 
float* y = new float[N]; 
// initialize N elements of x here 
absolute_value(N, x, y);
```

```c
// ISPC code: 
export void absolute_value( 
   uniform int N, 
   uniform float* x, 
   uniform float* y) 
{ 
   foreach (i = 0 ... N) 
   { 
     if (x[i] < 0) 
        y[i] = -x[i]; 
     else 
        y[i] = x[i]; 
 } 
}
```

这里可以把循环体看作 `function`，把 `foreach` 看作 `map`，仿佛是在将循环体映射到数组 `x` 和 `y` 的每个元素上。但严格来说：**“集合（collection）”在 ISPC 中并不是一等语言概念（first-class concept）**，它仅是通过程序员编写的数组索引逻辑隐式定义的（ISPC 中并没有语义为“将此代码映射到该数组全部元素”的原语）。

#### 示例 2：`absolute_repeat`（Slide 46）

```cpp
// main C++ code: 
const int N = 1024; 
float* x = new float[N/2]; 
float* y = new float[N]; 
// initialize N/2 elements of x here 
absolute_repeat(N/2, x, y);
```

```c
// ISPC code: 
export void absolute_repeat( 
   uniform int N, 
   uniform float* x, 
   uniform float* y) 
{ 
   foreach (i = 0 ... N) 
   { 
     if (x[i] < 0) 
        y[2*i] = -x[i]; 
     else 
        y[2*i] = x[i]; 
     y[2*i+1] = y[2*i]; 
 } 
}
```

这是一段完全合法的 ISPC 程序：计算 `x` 各元素的绝对值，并在输出数组 `y` 中重复写入两次。此时已经很难将其直观理解为对既有集合的纯 1 对 1 `map`。

#### 示例 3：`shift_negative`——非确定性风险（Slide 47）

```cpp
// main C++ code: 
const int N = 1024; 
float* x = new float[N]; 
float* y = new float[N]; 
// initialize N elements of x 
shift_negative(N, x, y);
```

```c
// ISPC code: 
export void shift_negative( 
   uniform int N, 
   uniform float* x, 
   uniform float* y) 
{ 
   foreach (i = 0 ... N) 
   { 
       if (i >= 1 && x[i] < 0) 
       y[i-1] = x[i]; 
     else 
       y[i] = x[i]; 
 } 
}
```

**这段程序是非确定性的（Non-deterministic）！** 例如当 `x[k] >= 0` 且 `x[k+1] < 0` 时，迭代 `i = k` 会写入 `y[k]`，而迭代 `i = k+1` 也会写入 `y[k]`，多个循环迭代竞争写入同一内存位置。由于数据并行模型（`foreach`）**不规定各迭代的执行顺序**，也不提供细粒度互斥/同步原语，因此该模型本就不适合编写具有此类跨迭代写冲突结构的程序。

### 6.3 严格的流编程模型（Stream Programming）及其优缺点（Slides 48–50）

#### 更“规范”的函数式数据并行写法（Slide 48）

以一种示意性的函数式流编程语法表达数据并行：

```cpp
// Main program (conceptual stream syntax, not ISPC):
const int N = 1024; 
stream<float> x(N);  // define collection 
stream<float> y(N);  // define collection 
// initialize N elements of x here 
// map function absolute_value onto  
// streams (collections) x, y 
absolute_value(x, y);

// "Kernel" definition:
void absolute_value(float x, float y) 
{ 
   if (x < 0) 
    y = -x; 
 else 
    y = x; 
}
```

这种函数式形态的数据并行通常被称为**流编程模型（Stream Programming Model）**：
- **流（Streams）**：数据元素的集合，各元素可彼此独立处理；
- **核函数（Kernels）**：**无副作用（side-effect-free）** 的函数，按元素作用于输入/输出集合；
- 每次核函数调用的输入、输出与临时变量可视为处于独立的私有地址空间中。

#### 流编程的优势（Slide 49）

```cpp
// Stream pipeline: input -> foo -> tmp -> bar -> output
const int N = 1024; 
stream<float> input(N);   
stream<float> output(N); 
stream<float> tmp(N); 
foo(input, tmp); 
bar(tmp, output);
```

由于核函数真正无副作用（无法写出非确定性数据竞争程序），编译器在编译期即可完全掌握程序的**全局数据流**：
1. **数据预取隐藏延迟**：每次核函数调用的输入和输出地址提前确定，可主动实施预取（Prefetching）隐藏访存延迟；
2. **生产者—消费者局部性优化（算子融合 / Kernel Fusion）**：编译器可自动将 `foo` 与 `bar` 融合为单一循环：

```cpp
parallel_for(int i=0; i<N; i++) 
{ 
   output[i] = bar(foo(input[i])); 
}
```

（注：原课件 Slide 49 示意代码写作 `input[x]`，语义为当前迭代元素 `input[i]`。）融合后，第一个核函数 `foo` 的输出 `tmp` 立即留在片上寄存器或缓存中交给 `bar` 处理，**完全无需写回片外主存**，极大节省内存带宽。上述优化由流编译器通过全局程序分析自动完成。

#### 流编程的局限性（Slide 50）

为了表达稍微复杂一点的数据重排（如前文的 `absolute_repeat`），流编程必须引入专门的数据流算子库（例如 `stream_repeat`）：

```cpp
// Stream version:
const int N = 1024; 
stream<float> input(N/2); 
stream<float> tmp(N);   
stream<float> output(N); 
// double length of stream by replicating 
// all elements 2x 
stream_repeat(2, input, tmp); 
absolute_value(tmp, output);
```

对比直接编写索引的 ISPC 代码：

```c
// ISPC code: 
export void absolute_repeat( 
   uniform int N, 
   uniform float* x, 
   uniform float* y) 
{ 
   foreach (i = 0 ... N) 
   { 
       float result; 
     if (x[i] < 0) 
        result = -x[i]; 
     else 
        result = x[i]; 
     y[2*i+1] = y[2*i] = result; 
 } 
}
```

在工程实践中，流编程往往不得不“祈祷编译器足够聪明”，能把 `stream_repeat` + `absolute_value` 融合优化为与手写 ISPC 等效的高效代码（甚至避免重复计算两遍 `absolute_value`）。这正是所有严格数据并行/流编程系统的“阿喀琉斯之踵”——程序员总在感叹：**“要是再多一个内置算子就好了……”（“If I just had one more operator”...）**。

### 6.4 关键数据并行通信原语：Gather 与 Scatter（Slides 51–52）

在数据并行系统中，不规则数据重排主要依靠两个核心通信原语：**Gather（聚集读取）**与 **Scatter（分散写入）**。

#### Gather：按索引流聚集输入后再执行核函数（Slide 51 左）

```cpp
// Stream version:
const int N = 1024; 
stream<float> input(N); 
stream<int> indices; 
stream<float> tmp_input(N);   
stream<float> output(N); 
stream_gather(input, indices, tmp_input); 
absolute_value(tmp_input, output);
```

```c
// ISPC equivalent: 
export void absolute_value( 
   uniform float N, 
   uniform float* input, 
   uniform float* output, 
   uniform int* indices) 
{ 
   foreach (i = 0 ... n) 
   { 
      float tmp = input[indices[i]]; 
      if (tmp < 0) 
         output[i] = -tmp; 
      else 
         output[i] = tmp; 
   } 
}
```

#### Scatter：执行核函数后再按索引流分散写回（Slide 51 右）

```cpp
// Stream version:
const int N = 1024; 
stream<float> input(N); 
stream<int> indices; 
stream<float> tmp_output(N);   
stream<float> output(N); 
absolute_value(input, tmp_output); 
stream_scatter(tmp_output, indices, output);
```

```c
// ISPC equivalent: 
export void absolute_value( 
   uniform float N, 
   uniform float* input, 
   uniform float* output, 
   uniform int* indices) 
{ 
   foreach (i = 0 ... n) 
   { 
      if (input[i] < 0) 
         output[indices[i]] = -input[i]; 
      else 
         output[indices[i]] = input[i]; 
   } 
}
```

（注：原课件 Slide 51 中 `uniform float N` 及循环边界 `0 ... n` 系幻灯片简写，实际应为 `uniform int N` 与 `0 ... N`，此处保留原文。）

#### Gather / Scatter 的硬件指令支持（Slide 52）

硬件指令 `gather(R1, R0, mem_base)` 的语义是：“以 `mem_base` 为基址，依据索引向量寄存器 `R0` 中的各个偏移量，从内存数组中读取对应元素并装入结果向量寄存器 `R1`。”例如当 8 宽索引向量 `R0 = [3, 12, 4, 9, 9, 15, 13, 0]` 时，8 条向量通道分别从 `mem_base[3], mem_base[12], ..., mem_base[0]` 取数（注意允许多个通道读取同一索引如 `9`）。

- **AVX2（2013）**：支持硬件 SIMD **Gather**，但**不支持 SIMD Scatter**（Scatter 必须退化为标量循环逐元素写回）；
- **AVX-512**：新增硬件 SIMD **Scatter** 指令；
- **GPU**：硬件原生支持 Gather 与 Scatter，但与连续向量 Load/Store 相比，**仍然属于高开销操作**。

### 6.5 数据并行模型总结（Slide 53）

- 数据并行的本质是通过施加刚性程序结构，简化并行编程并释放深度编译优化潜力；
- 基本范式是将无副作用函数 `map` 到大规模数据集合上，不同函数调用之间无通信，从而可按任意顺序（含完全并行）调度；
- 然而在工程实践中，许多追求极致性能的现代数据并行语言（如 **ISPC、OpenCL、CUDA**）并未严格强制函数式结构，而是选择了更灵活、程序员更熟悉的**命令式 C 风格语法**——这正是它们获得广泛采用的关键；
- 课程核心观点：函数式思维固然优秀，但编程系统施加的结构应当**助力实现高性能，而非成为阻碍高性能的桎梏**。

---

## 7. 混合编程模型与现代异构超算实践（Slides 54–58）

### 7.1 三大并行编程模型对比回顾（Slide 54）

- **共享地址空间**：通信无结构约束，隐含在普通 Load/Store 中；编程最自然，但极易踩坑（程序功能正确却性能低下）。
- **消息传递**：所有通信都结构化为显式消息；写出第一个能正确运行的程序通常比共享地址空间更难，但这种显式结构往往有助于更快获得第一个**正确且可扩展**的高性能程序。
- **数据并行**：将计算组织为覆盖数据集合的大型 `map`；假设存在用于读取输入和写回结果的共享地址空间，但严格限制 `map` 各迭代间的通信以保持独立性；现代主流实现（ISPC/CUDA/OpenCL）鼓励但不强制这一结构。

### 7.2 现代工程实践：混合编程模型（Slide 55）

真实高性能系统普遍采用**混合编程模型（Mixed Programming Models）**：

1. **节点内共享地址空间 + 节点间消息传递**：在集群单节点内部（硬件可高效支持共享内存）享受共享地址空间的便利，跨节点则强制使用显式消息传递（MPI）。这是工业界和超算领域最普遍的组合范式。
2. **类数据并行模型 + 局部共享内存同步原语**：在核函数内部允许有限形式的跨迭代通信。正如后续 CUDA/OpenCL 课程所示：使用数据并行模型横向扩展至大量核心，同时在同一核心（SM）内执行的线程块之间采用共享地址空间模型进行高速通信与同步。

### 7.3 异构超级计算机演进案例（Slides 56–57）

#### 历史标杆：LANL Roadrunner（2008 年世界第一，Slide 56）
- 规模：**3,240 个异构集群节点**通过网络互联；
- 单节点结构：
  - 2 颗双核 AMD CPU（共 4 核），共享 **16 GB 主存地址空间**；
  - 4 颗 8 核 IBM Cell 处理器（每颗 8 核），每颗 Cell 各自拥有独立的 **4 GB 地址空间**（与宿主内存分离）。

#### 现代标杆：LLNL El Capitan（2025 年世界第一，现次于 LineShine，Slide 57）
- 规模：**11,424 节点**（HPE Cray EX255a 架构，总配置 11,520 节点）异构集群，每节点搭载 **AMD Instinct MI300A APU**；
- **单节点硬件配置**：
  - **4 × AMD Instinct MI300A APU**，合计 **96 个 Zen 4 CPU 核心**、**912 个 CDNA 3 GPU 计算单元（CU）**、**512 GB 统一 HBM3 内存**、**4 × HPE Slingshot 200 Gb/s NIC**（总注入带宽 **100 GB/s**）；
  - **单颗 MI300A APU 内部**：
    - Zen 4 CPU：24 核心（3 个 CCD）；
    - CDNA 3 GPU：228 个 CU（6 个 XCD × 每 XCD 38 个 CU）；
    - **128 GB HBM3**，提供 **CPU + GPU 统一地址空间**，单 APU 带宽高达 **5.3 TB/s**；
  - **节点内互连**：4 颗 APU 之间通过 **AMD Infinity Fabric** 实现全互连（all-to-all）**缓存一致性统一节点地址空间**；
  - **节点间互连**：4 张 HPE Slingshot 200 Gb/s 网卡接入 **HPE Slingshot-11 Dragonfly 网络**。

对比 Roadrunner 与 El Capitan 可见：近二十年来，节点内 CPU 与加速器正不断走向**统一共享地址空间与缓存一致性**，而跨万级节点的集群尺度仍坚定依托高速消息传递网络。

### 7.4 抽象距离与本讲总结（Slide 58）

- 编程模型提供组织并行程序的思维框架，其抽象允许存在多种底层实现；
- 各编程模型施加的限制本质上反映了并行化与通信成本的物理现实：
  - 共享地址空间机器由硬件支撑任意处理器访问任意地址；
  - 消息传递机器可配备专用硬件加速消息收发与缓冲；
- **抽象距离（Abstraction Distance）权衡**：我们希望抽象距离**足够低**以保证性能可预测，同时又**足够高**以保持代码灵活性与可移植性；
- **多尺度思维**：现代计算机在不同硬件尺度上提供不同类型的通信能力，不同尺度需匹配最契合的编程模型；而深度性能优化往往要求工程师穿透抽象层，直接思考底层实现。

---

## 8. 处理器微架构回顾与 OS 线程映射思考题（Slides 59–63）

课程最后回归上一讲构造的现代多核处理器模型，将软件编程抽象与硬件执行资源无缝衔接。

### 8.1 回顾：四核 8 宽 SIMD 处理器（Slide 59）

观察到程序需重复执行同一循环体的大量迭代，可通过**在多个迭代间共享指令流（SIMD）**提升吞吐量。四核 8 宽 SIMD 处理器在每个核心上每周期可执行一条 8 宽 SIMD 指令：

```cpp
void sinx(int N, int terms, float* x, float* result) 
{ 
   // declare independent loop iterations 
   forall (int i from 0 to N-1)  
   { 
    float value = x[i]; 
    float numer = x[i] * x[i] * x[i]; 
    int denom = 6;  // 3! 
    int sign = -1; 
    for (int j=1; j<=terms; j++) 
    {  
       value += sign * numer / denom 
       numer *= x[i] * x[i]; 
       denom *= (2*j+2) * (2*j+3); 
       sign *= -1; 
      } 
      result[i] = value; 
   } 
}
```

![CMU 15-418 Slide 59：四核 8 宽 SIMD 处理器回顾——左侧为声明独立循环迭代的 sinx 伪代码，右侧展示 4 个独立核心，每个核心包含 1 套取指/译码（Fetch/Decode）单元、8 宽 SIMD 算术执行单元及 1 套执行上下文](/assets/images/04_progmodels_s59.png)

### 8.2 四核多线程与超标量 SIMD 处理器（Slides 60–62）

- **引入硬件多线程（Slide 60）**：由于内存访问延迟极长，在每个核心内增加第 2 套**执行上下文（Execution Context）**。当一个指令流因访存停顿（Stall）时，核心可迅速切换至另一条指令流继续执行算术指令，从而隐藏访存延迟。
- **引入超标量发射（Slide 61）**：每个核心配置两套 Fetch/Decode 单元、1 个标量执行单元（Exec 1）与 1 个 8 宽 SIMD 执行单元（SIMD Exec 2）。每核心每周期最多从同一条指令流发射执行 **2 条指令**（1 条标量指令 + 1 条 8 宽 SIMD 指令），遇到停顿则切换至另一条硬件线程上下文。
- **完整四核芯片整合（Slide 62）**：4 个超标量双路多线程 8 宽 SIMD 核心（全芯片最多 **8 条活跃硬件线程**），每核私有 L1/L2 Cache，经片上互连网络共享 L3 Cache 与内存控制器，通过内存总线连接 DRAM。

![CMU 15-418 Slide 62：现代四核处理器完整架构整合——4 个核心各自具备 2 套取指/译码、1 个标量执行单元与 1 个 8 宽 SIMD 执行单元、2 套硬件线程执行上下文以及私有 L1/L2 缓存，通过片上互连共享 L3 缓存与 DRAM 内存控制器](/assets/images/04_progmodels_s62.png)

### 8.3 思想实验：Pthreads 到硬件执行上下文的映射（Slide 63）

假设你编写了一个 C 应用程序，在如下处理器上运行：**2 个核心、每核 2 套执行上下文（共 4 个硬件执行上下文）、每核每周期最多 2 条指令（含 1 条 8 宽 SIMD 指令）**。

1. **问题 1：当程序派生 2 个 pthreads 时，“谁”负责将你的 pthreads 映射到处理器的硬件线程执行上下文？**
   - **答案**：**操作系统（Operating System）** 的线程调度器。
2. **问题 2：如果你是操作系统，你会如何将这 2 个 pthreads 分配到 4 个可用执行上下文上？**
   - 应将两个线程分别放置到**两个不同的物理核心**（例如 Core 0 的 Context 0 与 Core 1 的 Context 0），使每个线程独享一个物理核心的全部取指/译码带宽、标量/SIMD 执行单元及 L1/L2 缓存，避免同核争抢执行资源。
3. **问题 3：如果你的 C 程序派生了 5 个 pthreads，你又该如何将其分配到 4 个硬件执行上下文上？**
   - 此时发生**硬件线程超订（Oversubscription）**：同一时刻最多只有 4 个 pthread 能驻留在 4 套硬件执行上下文上并发运行，第 5 个线程只能在操作系统就绪队列中等待；OS 必须通过**分时抢占（Time-slicing）**与**上下文切换（Context Switch）**轮流调度这 5 个线程，进而引入寄存器状态保存/恢复开销与缓存局部性抖动。
