本讲（CMU 15-418/15-618 Fall 2026，原课件标注为 Lecture 3，课程体系编号 Lecture 04）围绕并行计算机体系结构与并行编程中最核心的认知原则展开：**严格区分“并行编程抽象”与“软硬件底层实现”**。前半讲以 Intel SPMD 编译器（ISPC）为例，完整剖析 SPMD 编程抽象、Gang 与程序实例语义、`uniform` / `varying` 类型系统、交错分配与分块分配对底层 SIMD 向量访存指令的影响、`foreach` 抽象、求和归约（Reduction）及多核任务（Task）；后半讲从系统分层视角切入，系统阐述**共享地址空间**、**消息传递**与**数据并行**三大通信抽象模型及其典型硬件实现（SMP、NUMA、商用多核 CPU、GPU、胖树与蜻蜓拓扑超算、MPI 集群与异构计算节点），揭示编程模型与硬件机器之间的灵活映射关系，最后回归现代超标量多线程 SIMD 处理器微架构与操作系统线程调度的思考实验。

## 1. 课程主题：抽象与实现（Slides 01–02）

### Slide 01 · 课程封面：并行编程抽象及其对应的软硬件实现

![Slide 01：并行编程抽象及其对应的软硬件实现](/assets/slides/04_progmodels/slide-01.jpg)

**并行计算机体系结构与编程**（Parallel Computer Architecture and Programming）
CMU 15-418 / 15-618，2026 年秋季学期

**第 3 讲：并行编程抽象（及其对应的硬件/软件实现）**
*Lecture 3: Parallel Programming Abstractions (and their corresponding HW/SW implementations)*

---

### Slide 02 · 本讲核心主题：抽象 vs. 实现

![Slide 02：本讲核心主题——抽象与实现](/assets/slides/04_progmodels/slide-02.jpg)

本讲的主题是这门课程中一个至关重要的核心思想。

这一核心主题就是：

**抽象 vs. 实现（Abstraction vs. implementation）**

> 将**抽象**与**实现**混为一谈，是学习本课程时最常见的困惑根源。

---

## 2. 实例剖析：使用 ISPC 编程（Slides 03–19）

### Slide 03 · 章节导引：以 ISPC 编程为例

![Slide 03：以 ISPC 编程为例](/assets/slides/04_progmodels/slide-03.jpg)

**实例剖析：使用 ISPC 编程**（An example: Programming with ISPC）

---

### Slide 04 · ISPC 简介

![Slide 04：ISPC 简介](/assets/slides/04_progmodels/slide-04.jpg)

**ISPC**

- **Intel SPMD Program Compiler**（Intel SPMD 程序编译器，简称 ISPC）
- **SPMD**：单程序多数据（Single Program, Multiple Data）
- 项目官网：`http://ispc.github.com/`

---

### Slide 05 · 回顾：上节课的 `sinx` 示例程序

![Slide 05：回顾上节课的 sinx 示例程序](/assets/slides/04_progmodels/slide-05.jpg)

**回顾：上节课的示例程序**

使用泰勒级数展开计算 $\sin(x)$：

$$\sin(x) = x - \frac{x^3}{3!} + \frac{x^5}{5!} - \frac{x^7}{7!} + \cdots$$

对包含 $N$ 个浮点数的数组中的每一个元素逐一计算 $\sin(x)$：

```cpp
void sinx(int N, int terms, float* x, float* result)
{
    for (int i=0; i<N; i++)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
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

---

### Slide 06 · ISPC 中的 `sin(x)` 与 SPMD 编程抽象

![Slide 06：ISPC 中的 sin(x) 代码与 SPMD 编程抽象](/assets/slides/04_progmodels/slide-06.jpg)

**ISPC 中的 $\sin(x)$**

使用泰勒级数展开 $\sin(x) = x - \frac{x^3}{3!} + \frac{x^5}{5!} - \frac{x^7}{7!} + \cdots$ 计算数组元素的正弦值。

**C++ 宿主代码：`main.cpp`**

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

**ISPC 代码：`sinx.ispc`**（图中以红色高亮显示 `export`、`uniform`、`programCount`、`programIndex` 等 ISPC 关键字）

```c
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
        uniform int denom = 6; // 3!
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

（注：原课件代码中 `value += sign * numer / denom` 行末省略了分号，此处忠实保留原貌。）

**SPMD 编程抽象**（SPMD programming abstraction）：

- 调用 ISPC 函数会派生出一组称为 **“Gang”**（实例组）的 ISPC **程序实例**（program instances）。
- 所有程序实例**并发地**（concurrently）执行同一份 ISPC 代码。
- 当函数返回时，所有程序实例均已执行完毕。

---

### Slide 07 · ISPC 中 `sin(x)` 的 SPMD 执行流程示意

![Slide 07：ISPC 中 sin(x) 的 SPMD 执行流程示意](/assets/slides/04_progmodels/slide-07.jpg)

**ISPC 中的 $\sin(x)$**：使用泰勒级数展开 $\sin(x) = x - \frac{x^3}{3!} + \frac{x^5}{5!} - \frac{x^7}{7!} + \cdots$ 计算正弦值。

左侧展示了 `main.cpp` 的 C++ 宿主代码，其中以红框重点标出了调用 ISPC 代码的语句：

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

**SPMD 编程抽象**：

- 调用 ISPC 函数会派生出一组称为 **“Gang”** 的 ISPC **程序实例**。
- 所有实例**并发**执行 ISPC 代码。
- 函数返回时，所有实例均已完成执行。

**右侧执行流图解**（在本示意图中 `programCount = 8`）：

1. **串行执行（C 代码）**：上方一条粗黑色向下箭头表示宿主 C/C++ 单线程顺序执行。
2. **调用 `sinx()`，开始执行 `programCount` 个 `sinx()` 实例（ISPC 代码）**：进入红框区域，控制流分叉为编号 `1 2 3 4 5 6 7 8` 的 8 条平行灰色向下箭头，表示 Gang 中的 8 个程序实例并发执行。
3. **`sinx()` 返回，ISPC 程序实例全部完成，恢复串行执行**：离开红框区域，8 条并行流隐式同步汇合。
4. **串行执行（C 代码）**：下方重新回到一条粗黑色向下箭头，继续执行后续宿主代码。

---

### Slide 08 · ISPC 核心关键字与交错分配策略

![Slide 08：ISPC 核心关键字与交错分配策略](/assets/slides/04_progmodels/slide-08.jpg)

**ISPC 中的 $\sin(x)$**
将数组元素以 **“交错”**（Interleaved）方式分配给各个程序实例。

左侧为 C++ 调用代码 `main.cpp`，右侧为采用交错分配的 `sinx.ispc` 代码（与 Slide 06 相同，注释为 `// assumes N % programCount = 0`）：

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
// ISPC code: sinx.ispc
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
        uniform int denom = 6; // 3!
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

**ISPC 核心关键字**（ISPC Keywords）：

- `programCount`：当前 Gang 中**同时执行的程序实例数量**（属于 `uniform` 值，所有实例看到的数值相同）。
- `programIndex`：**当前实例在 Gang 中的编号（ID）**（属于非一致值，即 `varying` 类型，每个实例各不相同）。
- `uniform`：一种类型修饰符，表明所有程序实例对该变量都持有**完全相同的值**。使用 `uniform` **纯粹是为了性能优化，并非保证程序正确性所必需**。

---

### Slide 09 · 程序实例到循环迭代的交错分配图示

![Slide 09：程序实例到循环迭代的交错分配图示](/assets/slides/04_progmodels/slide-09.jpg)

**程序实例到循环迭代的交错分配**（Interleaved assignment of program instances to loop iterations）

**图示详解**：

- 上方展示输出数组 `results` 的 16 个连续元素，下标从 `0` 到 `15`。
- 下方灰框表示一个由 ISPC 程序实例组成的 **“Gang”**，本例中包含 4 个实例（`programCount = 4`）：
  - **Instance 0**（`programIndex = 0`）
  - **Instance 1**（`programIndex = 1`）
  - **Instance 2**（`programIndex = 2`）
  - **Instance 3**（`programIndex = 3`）
- 箭头映射关系显示了步长为 `programCount = 4` 的交错分配方式：
  - 红色箭头从 **Instance 0** 指向数组下标 `0`、`4`、`8`、`12`；
  - 蓝色箭头从 **Instance 1** 指向数组下标 `1`、`5`、`9`、`13`；
  - 同理，**Instance 2** 负责 `2`、`6`、`10`、`14`，**Instance 3** 负责 `3`、`7`、`11`、`15`。

---

### Slide 10 · ISPC 如何利用 SIMD 指令实现 Gang 抽象

![Slide 10：ISPC 利用 SIMD 指令实现 Gang 抽象](/assets/slides/04_progmodels/slide-10.jpg)

**ISPC 使用 SIMD 指令来实现 Gang 抽象**（ISPC *implements* the gang abstraction using SIMD instructions）

左侧代码（`main.cpp`）与右侧 8 实例执行流图与 Slide 07 一致，下方将**抽象**与**实现**并列对比：

- **SPMD 编程抽象**（SPMD programming **abstraction**）：
  - 调用 ISPC 函数会派生出一组称为“Gang”的 ISPC 程序实例；
  - 所有实例并发运行 ISPC 代码；
  - 函数返回时，所有实例均已执行完毕。
- **ISPC 编译器生成 SIMD 实现**（ISPC compiler generates SIMD **implementation**）：
  - **一个 Gang 中的实例数量等于硬件的 SIMD 宽度**（或硬件 SIMD 宽度的小倍数）；
  - ISPC 编译器生成包含 SIMD 向量指令的二进制目标文件（`.o`）；
  - C++ 代码像常规链接一样链接该目标文件即可调用。

---

### Slide 11 · ISPC 中的 `sin(x)` 版本 2：分块分配

![Slide 11：ISPC 中的 sin(x) 版本 2——分块分配](/assets/slides/04_progmodels/slide-11.jpg)

**ISPC 中的 $\sin(x)$：版本 2**
将数组元素以 **“分块”**（Blocked）方式分配给各个程序实例。

**C++ 代码：`main.cpp`**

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
        uniform int denom = 6; // 3!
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

（注：原课件中该页分母更新误写为 `denom *= (j+3) * (j+4);`，与 Slide 06 正确的 `(2*j+2) * (2*j+3)` 略有笔误，此处忠实保留原课件代码；关键改动在于外层循环改为每个实例连续处理 `count = N / programCount` 个元素。）

---

### Slide 12 · 程序实例到循环迭代的分块分配图示

![Slide 12：程序实例到循环迭代的分块分配图示](/assets/slides/04_progmodels/slide-12.jpg)

**程序实例到循环迭代的分块分配**（Blocked assignment of program instances to loop iterations）

**图示详解**：

- 上方展示输出数组 `results` 的 16 个连续元素（下标 `0` 至 `15`）。
- 下方灰框为包含 4 个实例的 ISPC 程序实例“Gang”（`programCount = 4`）：**Instance 0** 至 **Instance 3**。
- 每个实例分得数组中一段连续的块：
  - 红色箭头从 **Instance 0**（`programIndex = 0`）指向下标 `0`、`1`、`2`、`3`；
  - 蓝色箭头从 **Instance 1**（`programIndex = 1`）指向下标 `4`、`5`、`6`、`7`；
  - 同理，**Instance 2** 负责 `8`、`9`、`10`、`11`，**Instance 3** 负责 `12`、`13`、`14`、`15`。

---

### Slide 13 · 调度分析：交错分配与连续向量加载（Packed Load）

![Slide 13：交错分配的 SIMD 调度与打包加载指令](/assets/slides/04_progmodels/slide-13.jpg)

**调度方式：交错分配**（Schedule: interleaved assignment）

上方灰框为包含 4 个实例的 ISPC Gang（`programCount = 4`），左侧时间轴（`time`）自上而下依次推进外层循环迭代（图中标注为 `i=0`、`i=1`、`i=2`、`i=3` 四个时间步）：

| 时间步 | Instance 0 (`programIndex = 0`) | Instance 1 (`programIndex = 1`) | Instance 2 (`programIndex = 2`) | Instance 3 (`programIndex = 3`) |
| :--- | :---: | :---: | :---: | :---: |
| `i=0`（红框标出，`_mm_load_ps1`） | `0` | `1` | `2` | `3` |
| `i=1` | `4` | `5` | `6` | `7` |
| `i=2` | `8` | `9` | `10` | `11` |
| `i=3` | `12` | `13` | `14` | `15` |

**左下角核心结论**：

- 单条 **“打包加载”**（packed load）SSE 指令（课件标注为 `_mm_load_ps1`）即可高效地为所有程序实例完成：
  ```c
  float value = x[idx];
  ```
  因为在同一时刻 4 个实例访问的 4 个数值（如 `0, 1, 2, 3`）在内存中是**连续存放**的。

（译者注：SSE 中加载 4 个连续单精度浮点数的内联函数实际上是 `_mm_load_ps` / `_mm_loadu_ps`，原课件文字写作 `_mm_load_ps1`。）

**右下角对应代码片段**：

```c
...
// assumes N % programCount = 0
for (uniform int i=0; i<N; i+=programCount)
{
    int idx = i + programIndex;
    float value = x[idx];
...
```

---

### Slide 14 · 调度分析：分块分配与非连续聚集加载（Gather）

![Slide 14：分块分配的 SIMD 调度与 Gather 聚集加载指令](/assets/slides/04_progmodels/slide-14.jpg)

**调度方式：分块分配**（Schedule: blocked assignment）

同样是包含 4 个实例的 ISPC Gang（`programCount = 4`），左侧时间轴（`time`）自上而下推进 `i=0` 至 `i=3` 四个时间步：

| 时间步 | Instance 0 (`programIndex = 0`) | Instance 1 (`programIndex = 1`) | Instance 2 (`programIndex = 2`) | Instance 3 (`programIndex = 3`) |
| :--- | :---: | :---: | :---: | :---: |
| `i=0`（红框标出，`_mm_i32gather`） | `0` | `4` | `8` | `12` |
| `i=1` | `1` | `5` | `9` | `13` |
| `i=2` | `2` | `6` | `10` | `14` |
| `i=3` | `3` | `7` | `11` | `15` |

**左下角核心结论**：

- 此时 `float value = x[idx];` 在同一时钟步访问的是内存中 **4 个不连续的地址**（例如 `i=0` 时为 `0, 4, 8, 12`）。
- 因此底层需要借助 **“gather”**（聚集）指令（如红框右侧标注的 `_mm_i32gather`）来实现该加载操作。
- `gather` 是一条结构更复杂、执行代价更高的 SIMD 指令（在 x86 平台上直到 2013 年才作为 **AVX2** 指令集的一部分引入）。

**右下角对应代码片段**：

```c
uniform int count = N / programCount;
int start = programIndex * count;
for (uniform int i=0; i<count; i++) {
    int idx = start + i;
    float value = x[idx];
...
```

---

### Slide 15 · 使用 `foreach` 提升抽象层级

![Slide 15：使用 foreach 提升抽象层级](/assets/slides/04_progmodels/slide-15.jpg)

**借助 `foreach` 提升抽象层级**（Raising level of abstraction with `foreach`）

使用泰勒级数展开 $\sin(x) = x - \frac{x^3}{3!} + \frac{x^5}{5!} - \frac{x^7}{7!} + \cdots$ 计算数组元素的正弦值。

**C++ 代码：`main.cpp`**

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

**ISPC 代码：`sinx.ispc`**（图中以红框突出标出 `foreach (i = 0 ... N)` 一行）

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
        uniform int denom = 6; // 3!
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

（注：原课件中末行遗留笔误写作 `result[idx] = value;`，实际应为 `result[i] = value;`。）

**`foreach`：ISPC 的核心语言构造**

- **`foreach` 用于声明并行循环迭代**：
  - 程序员通过它表达的是：这些迭代需要由**一个 Gang 中的所有实例协作完成**。
- **由 ISPC 实现来决定如何将迭代分配给 Gang 中的程序实例**：
  - 当前的 ISPC **实现**采用静态交错分配（static interleaved assignment），但该**抽象本身允许采用其他不同的分配方式**。

---

### Slide 16 · ISPC 总结：抽象 vs. 实现

![Slide 16：ISPC 总结——抽象与实现](/assets/slides/04_progmodels/slide-16.jpg)

**ISPC：抽象 vs. 实现**

- **单程序多数据（SPMD）编程模型**：
  - 程序员的“心智模型”是：运行一个 Gang 等价于派生出 `programCount` 个逻辑指令流（每个指令流拥有各自不同的 `programIndex` 值）。
  - 这就是**编程抽象**。
  - 程序是围绕这一抽象编写的。
- **单指令多数据（SIMD）底层实现**：
  - ISPC 编译器生成向量指令（如 SSE4 或 AVX），用以执行一个 ISPC Gang 所描述的计算逻辑。
  - ISPC 编译器自动处理条件控制流到向量指令的映射（例如通过向量通道掩码 masking vector lanes 等机制）。
- **ISPC 的语义有时会显得微妙而棘手**：
  - SPMD 抽象 + `uniform` 值机制（这让底层实现细节在一定程度上透过抽象“显露”了出来）。

---

### Slide 17 · ISPC 讨论：求和“归约”（Reduction）与类型检查

![Slide 17：ISPC 讨论——数组求和归约与类型错误](/assets/slides/04_progmodels/slide-17.jpg)

**ISPC 讨论：求和“归约”（sum “reduction”）**
任务：并行计算数组中所有元素的总和。

**左侧错误写法：`sumall1`**（图中红框标出 `sum += x[i];` 并以红色箭头指向下方报错解释）

```c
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

**错误原因分析**：

- `sum` 的类型是 `uniform float`（所有程序实例共享同一份变量副本）。
- `x[i]` **不是**一个 `uniform` 表达式（每个程序实例读取的数值互不相同，属于 `varying`）。
- **结果**：触发**编译期类型错误**（compile-time type error）。

**右侧正确的 ISPC 解法：`sumall2`**（Correct ISPC solution）

```c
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

---

### Slide 18 · ISPC 求和归约的底层 AVX 内联函数等价实现

![Slide 18：ISPC 求和归约与手写 C + AVX 内联函数实现对比](/assets/slides/04_progmodels/slide-18.jpg)

**ISPC 讨论：求和“归约”**
任务：并行计算数组中所有元素的总和。

**工作原理说明**：

- 每个程序实例在本地累加一个**私有的部分和** `partial`（无需跨实例通信）。
- 循环结束后，使用跨实例通信原语 `reduce_add()` 将所有部分和相加汇总。对所有程序实例而言，最终得到的总和完全一致（`reduce_add()` 返回 `uniform float` 类型）。
- 右侧的 ISPC 代码在底层的执行方式，类似于下方手写的 **C + AVX 内联函数（intrinsics）** 实现：*

**右侧 ISPC 代码**：

```c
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

**左下角等价 C + AVX 内联函数实现**：

```c
float sumall2(int N, float* x) {
    float tmp[8]; // assume 16-byte alignment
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

（译者注：原课件手写伪代码中类型写作 `__mm256`、注释写作 16 字节对齐；标准 AVX 内联函数类型名为 `__m256`，且对齐加载 `_mm256_load_ps` 实际要求 32 字节对齐。）

> **\* 自我检测（Self-test）**：如果你能彻底理解为什么下方这段 AVX 实现完全符合 ISPC Gang 抽象的语义，那么你对 ISPC 就已经掌握得非常扎实了。

---

### Slide 19 · ISPC 任务（Tasks）与多核并行

![Slide 19：ISPC 任务与多核并行](/assets/slides/04_progmodels/slide-19.jpg)

**ISPC 任务（ISPC tasks）**

- ISPC 的 **Gang 抽象**是在**单个 CPU 核心**上通过 SIMD 指令实现的。
- 因此……前面所有幻灯片里展示的代码，在 GHC 机房的四核机器上实际都**只会运行在四个核心中的某一个核心上**。
- ISPC 还提供了另一种抽象——**“task”（任务）**，专门用于实现**多核并行执行**。具体用法留待同学们课后自行阅读文档了解。

---

## 3. 系统分层与三大通信抽象总览（Slides 20–24）

### Slide 20 · 后半讲导览：三大并行编程模型与三大机器体系结构

![Slide 20：后半讲导览——三大编程模型与三大机器体系结构](/assets/slides/04_progmodels/slide-20.jpg)

**本讲的后半部分**

- **三种并行编程模型**（Three parallel programming models）：
  - 它们之间的核心区别在于向程序员呈现的**通信抽象**（communication abstractions）不同。
  - 编程模型深刻影响程序员在编写并行程序时的思维方式。
- **三种机器体系结构**（Three machine architectures）：
  - 即硬件向底层软件暴露的抽象接口。
  - 通常直接反映了硬件底层实现所具备的能力。
- 接下来我们将重点关注它们在**通信与协作**机制上的差异。

---

### Slide 21 · 系统分层结构：接口、实现、接口……

![Slide 21：系统分层结构——接口与实现交替堆叠](/assets/slides/04_progmodels/slide-21.jpg)

**系统分层：接口、实现、接口……**（System layers: interface, implementation, interface, ...）

图示自上而下展示了并行计算系统的完整层次结构，并用颜色与字体区分三类要素：
- **蓝色斜体文字**：抽象 / 概念（abstraction / concept）
- **红色斜体文字**：系统接口（system interface）
- **黑色正体文字**：系统实现（system implementation）

**自顶向下的层级解析**：

1. **并行应用程序（Parallel Applications）**（黑色实现层）
2. 虚线框内为 **“编程模型”（Programming model，提供思考程序结构的思维框架）**（蓝色抽象层），包含两大核心抽象：
   - 描述并发、并行或独立计算的抽象（Abstractions for describing concurrent, parallel, or independent computation）
   - 描述通信的抽象（Abstractions for describing communication）
3. *红色分界线接口*：**语言或库提供的原语 / 机制**（Language or library primitives/mechanisms）
4. **编译器和/或并行运行时**（Compiler and/or parallel runtime）（浅灰实现层）
5. *红色分界线接口*：**操作系统系统调用 API**（OS system call API）
6. **操作系统**（Operating system）（浅灰实现层）
7. *加粗红色分界线接口*：**硬件体系结构（软硬件边界）**（Hardware Architecture, HW/SW boundary）
8. **微架构（硬件实现）**（Micro-architecture, hardware implementation）（深灰实现层）

---

### Slide 22 · 实例：使用 pthreads 表达并行性

![Slide 22：使用 pthreads 表达并行性的系统分层映射](/assets/slides/04_progmodels/slide-22.jpg)

**实例：使用 pthreads 表达并行性**（Example: expressing parallelism with pthreads）

同样沿用三色图例（蓝色斜体：抽象/概念；红色斜体：系统接口；黑色正体：系统实现），图示以向下箭头勾勒出 pthreads 程序的完整调用链：

1. **并行应用（Parallel Application）**
2. 虚线框（**线程编程模型**，Thread Programming model）：**并发计算抽象——线程（a thread）**
3. ↓ 通过红色接口 **`pthread_create()`**
4. ↓ 进入 **`pthread` 库实现**（pthread library implementation）
5. ↓ 通过红色接口 **系统调用 API（System call API）** 进入 **操作系统支持：内核线程管理**（OS support: kernel thread management）
6. ↓ 跨越加粗红色软硬件边界 **`x86-64`**
7. 落地到最底层的 **现代多核 CPU**（modern multi-core CPU）

---

### Slide 23 · 实例：使用 ISPC 表达并行性

![Slide 23：使用 ISPC 表达并行性的系统分层映射](/assets/slides/04_progmodels/slide-23.jpg)

**实例：使用 ISPC 表达并行性**（Example: expressing parallelism with ISPC）

图示清晰对比了 ISPC Gang 模型与 pthreads 在系统分层路径上的本质差异：

1. **并行应用（Parallel Applications）**
2. 虚线框（**ISPC 编程模型**，ISPC Programming model）：**描述并行计算的抽象**：
   - 1. 用于显式指定**同时执行**（真并行，true parallelism）的抽象（即调用 ISPC 函数派生 Gang）
   - 2. 用于指定**独立工作**（潜在并行，potentially parallel）的抽象（即 `foreach` 迭代）
3. ↓ 通过红色接口 **ISPC 语言（调用 ISPC 函数、`foreach` 构造）**
4. ↓ 进入 **ISPC 编译器**（ISPC compiler）
5. ↓ **关键视觉特征**：向下箭头**完全绕过了**右侧的 **系统调用 API / 操作系统支持**（OS support），直接穿透到加粗红色软硬件边界 **`x86-64`（包含 AVX 向量指令）**！
6. 落地到最底层的 **CPU 单个核心**（single-core of CPU）。

> **底部说明（Note）**：本图仅针对 ISPC 的 **Gang 抽象**。ISPC 同时也提供了用于多核执行的 **“task”** 语言原语。这里没有画出对应的分层图，但思考一下加入 `task` 后的系统分层图会长什么样会非常有意思（例如需要借助运行时线程池并经由 OS 线程调度映射到多核 CPU）。

---

### Slide 24 · 三大通信抽象模型总览

![Slide 24：三大通信抽象模型](/assets/slides/04_progmodels/slide-24.jpg)

**三种通信模型（抽象）**（Three models of communication (abstractions)）

1. **共享地址空间**（Shared address space）
2. **消息传递**（Message passing）
3. **数据并行**（Data parallel）

---

## 4. 共享地址空间模型与硬件实现（Slides 25–37）

### Slide 25 · 章节导引：共享地址空间通信模型

![Slide 25：共享地址空间通信模型](/assets/slides/04_progmodels/slide-25.jpg)

**共享地址空间通信模型**（Shared address space model of communication）

---

### Slide 26 · 共享地址空间模型（抽象）：共享变量读写通信

![Slide 26：共享地址空间模型——通过共享变量读写通信](/assets/slides/04_progmodels/slide-26.jpg)

**共享地址空间模型（抽象）**

- 线程通过**读/写共享变量**进行通信。
- 共享变量就像一块**巨大的公告板（a big bulletin board）**：
  - 任何线程都可以读取或写入共享变量。

**类 C 伪代码示例**：

```c
// Thread 1:
int x = 0;
spawn_thread(foo, &x);
x = 1;
```

```c
// Thread 2:
void foo(int* x) {
    while (x == 0) {}
    print x;
}
```

**下方通信示意图解析**（通信操作以红色标出）：

- 右侧黄色方框代表 **共享地址空间**（Shared address space），其中存放着变量 **`x`**。
- 左侧 **Thread 1** 发出一条红色箭头指向 `x`，标注为 **`Store to x`**（写入 `x`）。
- 从 `x` 发出一条红色箭头指向左侧 **Thread 2**，标注为 **`Load from x`**（读取 `x`）。

> 底部脚注：为求简明，伪代码采用类 C 风格的示意语法（实际 C 语言中 Thread 2 需解引用 `*x`）。

---

### Slide 27 · 共享地址空间模型（抽象）：作为共享变量的同步原语

![Slide 27：共享地址空间模型——同步原语也是共享变量](/assets/slides/04_progmodels/slide-27.jpg)

**共享地址空间模型（抽象）**

**同步原语（Synchronization primitives）同样也是共享变量**：例如**锁（locks）**。

**类 C 伪代码示例**（图中 `lock()` 与 `unlock()` 以红色标出）：

```c
// Thread 1:
int x = 0;
Lock my_lock;

spawn_thread(foo, &x, &my_lock);

mylock.lock();
x++;
mylock.unlock();
```

```c
// Thread 2:
void foo(int* x, lock* my_lock)
{
    my_lock->lock();
    x++;
    my_lock->unlock();

    print x;
}
```

> 底部脚注：为求简明，伪代码采用类 C 风格的示意语法。

---

### Slide 28 · 共享地址空间模型（抽象）核心特征总结

![Slide 28：共享地址空间模型核心特征总结](/assets/slides/04_progmodels/slide-28.jpg)

**共享地址空间模型（抽象）**

- **线程通过以下两种方式进行通信**：
  - **读/写共享变量**：
    - 线程间通信**隐含在内存读写操作之中**；
    - 线程 1 向 `X` 写入（store）；
    - 随后线程 2 读取 `X`（并观察到线程 1 对其值的更新）。
  - **操作同步原语**：
    - 例如使用锁（locks）来确保临界区的互斥访问。
- **这是串行编程的自然延伸**：
  - 事实上，到目前为止我们在课堂上的所有讨论都默认假设了共享地址空间！
- **直观类比**：共享变量就像一块**巨大的公告板**——任何线程都可以自由读取或写入上面的共享变量。

---

### Slide 29 · 共享地址空间的硬件实现：SMP 与“舞厅式”互连组织

![Slide 29：共享地址空间的硬件实现——SMP 架构与互连网络](/assets/slides/04_progmodels/slide-29.jpg)

**共享地址空间的硬件实现**（HW implementation of a shared address space）

**核心思想**：**任何处理器都可以直接引用（directly reference）任何内存地址。**

**左侧图解：“舞厅式”组织结构（“Dance-hall” organization）**：

- 上排并列放置 4 个 **处理器（Processor）**，每个处理器自带一个 **本地缓存（Local Cache）**；
- 中间是一条贯穿全局的 **互连网络（Interconnect）**；
- 下排连接共享的 **内存（Memory）** 与 **I/O** 子系统；
- 所有处理器与内存分列“舞池（互连网络）”两侧，彼此距离相等，故形象地称为“舞厅式”架构。

**右侧图解：典型互连网络实例（Interconnect examples）**：

1. **共享总线（Shared Bus）**：4 个处理器与 2 个内存模块共同挂接在一条双向共享总线上。
2. **交叉开关（Crossbar）**：4 个处理器与 2 个内存模块构成全交叉矩阵网格，提供点对点直连通路。
3. **多级互连网络（Multi-stage network）**：4 个处理器与 4 个内存模块之间通过多层交换节点（图中为两级 $2\times 2$ 开关构成的网络）相连。

**对称（共享内存）多处理器（Symmetric (shared-memory) multi-processor, SMP）**：

- **统一内存访问时间（Uniform memory access time, UMA）**：对所有处理器而言，访问任意未缓存\*内存地址的开销都是相同的。

> 底部脚注：\* 缓存（caching）本身会引入非一致的访问时间，但这一问题我们将在后续课程中讨论。

---

### Slide 30 · 共享地址空间硬件架构：商用 x86 多核处理器实例

![Slide 30：商用 x86 共享地址空间硬件架构实例](/assets/slides/04_progmodels/slide-30.jpg)

**共享地址空间硬件体系结构——商用 x86 实例**（Commodity x86 examples）

**左侧两张芯片内核照片（Die Shots）**：

1. **Intel Core i7（四核）**：标注为 **片上互连采用环形总线（interconnect is a ring）**。芯片平面图清晰标出了顶部的 `Memory Controller`（内存控制器）、中间排布的 4 个 `Core` 与中央 `Queue`、左右两侧的 `Misc IO` 及 `QPI 0` / `QPI 1` 接口，以及下方大面积的 `Shared L3 Cache`（共享三级缓存）。
2. **AMD Phenom II（六核）**：黄框标出了芯片上对称分布的 6 个处理器核心。

**右侧抽象结构图**：

- 片内包含 `Core 1`、`Core 2`、`Core 3`、`Core 4` 四个核心，通过 **片上网络（On chip network）** 汇聚到集成的 **内存控制器（Memory Controller）**，再向外连接片外的 **内存（Memory）**。

---

### Slide 31 · SUN Niagara 2（UltraSPARC T2）八核交叉开关架构

![Slide 31：SUN Niagara 2 八核交叉开关架构与芯片布局](/assets/slides/04_progmodels/slide-31.jpg)

**SUN Niagara 2（UltraSPARC T2）**

**左侧芯片平面图（八核，Eight cores）**：

- 芯片上下各排布 4 个 SPARC 核心（`SPARC Core 0, 1, 5, 4` 位于上方，`SPARC Core 2, 3, 7, 6` 位于下方），两侧分布 8 个 L2 缓存数据体（`L2 Data Bank 0–7`）和 4 个内存控制单元（`MCU0–MCU3`），以及 L2 Tag 阵列和 I/O 模块。
- 红色箭头直接指向芯片正中央的 **`CCX`（CPU-Cache Crossbar）**，并注明：
  > **注意交叉开关的芯片面积：大约相当于一个完整处理器核心的硅片面积！**（Note area of crossbar: about die area of one core）

**右侧逻辑拓扑图**：

- 左侧 8 个 **处理器（Processor）** 全部接入中央的 **交叉开关（Crossbar Switch）**；
- 右侧通过交叉开关连接到 4 组 **L2 缓存（L2 cache）— 内存（Memory）** 通路。

---

### Slide 32 · 非统一内存访问（NUMA）原理与可扩展性权衡

![Slide 32：非统一内存访问 NUMA 架构与可扩展性分析](/assets/slides/04_progmodels/slide-32.jpg)

**非统一内存访问（Non-uniform memory access, NUMA）**

所有处理器依然可以访问系统中的任意内存位置，但是……**不同处理器访问同一内存位置的开销（延迟和/或带宽）是不同的。**

**架构图示**：

- 系统中有 4 个 **处理器（Processor）**，各自带有 **本地缓存（Local Cache）**，且**直接挂接了一块本地内存（Memory）**；
- 4 个“处理器 + 本地内存”节点再通过底部的 **互连网络（Interconnect）** 相互连接。
- 访问本地直连内存无需经过互连网络，而访问其他节点上的远端内存则必须跨越互连网络。

**核心权衡要点**：

- **在系统中维持统一访问时间（UMA）的根本难题：可扩展性（scalability）**：
  - **好的一面**：访存开销处处一致；
  - **坏的一面**：访存开销**处处一样糟糕**（内存对所有处理器而言都同样遥远）。
- **NUMA 设计具有更好的可扩展性**：
  - 对**本地内存（local memory）**具备**低延迟**与**高带宽**。
- **付出的代价是增加了程序员性能调优的工作量**：
  - 发现并充分利用**数据局部性**（locality）对性能至关重要（希望绝大多数内存访问都落在本地内存中）。

---

### Slide 33 · NUMA 实例：现代双路插槽（Dual-Socket）服务器配置

![Slide 33：现代双路服务器 NUMA 配置示意图](/assets/slides/04_progmodels/slide-33.jpg)

**非统一内存访问（NUMA）**

**示例**：从 **Core 5–8** 访问内存地址 **`X`** 的延迟，高于从 **Core 1–4** 访问 **`X`** 的延迟。

**实例：现代双路插槽配置（modern dual-socket configuration）**

- 左侧配图展示了带有两个 CPU 插槽和两组独立内存条插槽的双路服务器主板实物图。
- 右侧结构图展示了两颗四核 CPU 插槽的互连关系：
  - **左侧插槽**：包含 `Core 1–4`，经片上网络连至左侧 `Memory Controller` 与左侧 `Memory`（变量 **`X`** 位于左侧内存中，以黄框标出）；
  - **右侧插槽**：包含 `Core 5–8`，经片上网络（红箭头标出 **On chip network**）连至右侧 `Memory Controller` 与右侧 `Memory`；
  - 两颗 CPU 的内存控制器之间通过跨插槽高速总线互联，红箭头标注为 **AMD Hyper-transport / Intel QuickPath (QPI)**。
- 因此，Core 1–4 可直接经本地内存控制器访问 `X`，而 Core 5–8 访问 `X` 必须多跨一跳 QPI / HyperTransport 链路，导致访存延迟升高。

---

### Slide 34 · NVIDIA B200 GPU（2025）架构实例

![Slide 34：NVIDIA B200 GPU 2025 架构图](/assets/slides/04_progmodels/slide-34.jpg)

**NVIDIA B200 GPU（2025）**

- **144 个流式多处理器（SMs）**（144 streaming multiprocessors）
- **18,944 个“CUDA 核心”**（18944 “CUDA cores”）

**Blackwell 双裸片（Dual-Die）架构图细节标注**：

- **裸片间高速互连**：中央纵向贯通 **`NV-HBI`**，标注为 **High Bandwidth Interface：10 TB/s Die-to-Die**（10 TB/s 裸片间高带宽接口），将左右两颗对称裸片无缝统一为单一共享地址空间的 GPU。
- **计算与缓存阵列**：左右两片共包含 8 个 **图形处理集群（GPC，Graphics Processor Cluster）**、4 块 **L2 缓存（L2 Cache）**，以及 2 个带多实例 GPU 控制的 **GigaThread 引擎（GigaThread Engine with MIG Control）** 与 **`NVDEC`** 视频解码器；满血架构标注为 **160 SMs per GPU：640 Tensor Cores\*，15 PetaFLOPS Dense NVFP4**（B200 商用规格启用其中 144 个 SM）。
- **高带宽显存子系统**：芯片上下两侧分布 8 个 **HBM 控制器（HBM CTRL）**，标注 **288 GB HBM3E 显存\*（12-Hi 堆叠，带宽高达 8 TB/s）**。
- **外部高速接口与安全特性**：
  - 左上角：**x16 PCIe Gen 6**（256 GB/s CPU 宿主接口）；
  - 左侧：**NVLink v5**（1,800 GB/s 至 NVLink Switch）；
  - 右侧：**NVLink-C2C**（900 GB/s 一致性 CPU-GPU 接口）；
  - 左下角：**机密计算（Confidential Computing，支持 TEE-I/O）**。

---

### Slide 35 · SGI Altix UV 1000：4096 核单一共享地址空间与胖树互连

![Slide 35：SGI Altix UV 1000 4096 核共享地址空间与胖树拓扑](/assets/slides/04_progmodels/slide-35.jpg)

**SGI Altix UV 1000**

- **256 个刀片节点，每个刀片 2 颗 CPU，每颗 CPU 8 个核心 = 4,096 个核心**
- **单一共享地址空间**（Single shared address space）
- **互连网络：胖树（fat tree）**

**配图说明**：

- 左侧示意图展示了 **胖树拓扑（Fat tree topology）** 的高维度多路径互连结构；
- 右侧实景照片展示了部署于匹兹堡超级计算中心（Image credit: Pittsburgh Supercomputing Center）的 SGI Altix UV 1000 机柜阵列。

---

### Slide 36 · 劳伦斯利弗莫尔国家实验室 El Capitan 超算与蜻蜓拓扑

![Slide 36：LLNL El Capitan 超算节点互连与蜻蜓拓扑](/assets/slides/04_progmodels/slide-36.jpg)

**劳伦斯利弗莫尔国家实验室：El Capitan**（Lawrence Livermore National Laboratory: El Capitan）

- **11,424 节点集群（CPU + GPU）**

**图解详解**：

- **右上角**：El Capitan 超级计算机机柜实景照片（机柜面板印有优胜美地酋长岩全景图）。
- **左侧单节点互连图**：
  - 顶部为 **近节点本地存储（Near Node Local Storage）**，通过紫色连线 **`PCIe-G4 (x4)`**（单向 `8 GB/s/direction`）接入节点；
  - 中部为 **4 颗 `MI300A` APU**，彼此之间通过黄色全互连链路 **`xGMI3`** 相连（单向 `2 × 64 GB/s/direction`）；
  - 下方通过红色连线 **`PCIe-G4 ESM (x16)`**（单向 `50 GB/s/direction`）连接到两张双口 **`CASSINI`** 网卡（共 4 个 `NIC`）；
  - 每张网卡向下伸出两条蓝色链路 **`200G Slingshot`**（每通道单向 `25 GB/s/direction`）接入全局集群网络。
- **右下角：蜻蜓拓扑（Dragonfly Topology）**：
  - 引用自 ISCA 经典论文 *Technology-Driven, Highly-Scalable Dragonfly Topology*（作者：John Kim、William J. Dally、Steve Scott、Dennis Abts）；
  - 拓扑图展示了分组全互连的层级思想：末端为 **端点（Endpoints）**，组内通过 **组内链路（Intra-group links）** 紧密相连，各组之间通过全局 **组间链路（Inter-group links）** 全互连，从而在超大规模节点下保持极低网络直径。

---

### Slide 37 · 共享地址空间模型总结

![Slide 37：共享地址空间模型总结](/assets/slides/04_progmodels/slide-37.jpg)

**总结：共享地址空间模型**（Summary: shared address space model）

- **通信抽象**：
  - 线程通过读写共享变量交换数据；
  - 线程通过操作同步原语进行协调：如锁（locks）、信号量（semaphores）等；
  - 是单处理器顺序编程的逻辑自然延伸。\*
- **需要硬件支持才能高效实现**：
  - 任何处理器都可以对任意地址执行加载（load）和存储（store）操作（这正是它的共享地址空间！）；
  - 即使采用 NUMA 架构，大规模扩展的成本依然十分高昂（这也是超级计算机造价昂贵的重要原因之一）。

> 底部脚注：\* 但在 NUMA 实现下，为了获得理想性能，程序员必须显式思考并优化数据局部性。

---

## 5. 消息传递模型与模型—硬件映射关系（Slides 38–41）

### Slide 38 · 章节导引：消息传递通信模型

![Slide 38：消息传递通信模型](/assets/slides/04_progmodels/slide-38.jpg)

**消息传递通信模型**（Message passing model of communication）

---

### Slide 39 · 消息传递模型（抽象）：私有地址空间与显式收发

![Slide 39：消息传递模型抽象与收发原语示意图](/assets/slides/04_progmodels/slide-39.jpg)

**消息传递模型（抽象）**（Message passing model (abstraction)）

- 线程运行在**各自私有的地址空间**（private address spaces）中。
- 线程通过**发送与接收消息**（sending/receiving messages）进行通信：
  - **`send`**：指定接收方、待传输的数据缓冲区，以及可选的消息标识符（“标签”，tag）；
  - **`receive`**：指定发送方、用于存放接收数据的缓冲区，以及可选的消息标识符；
  - **发送消息是线程 1 与线程 2 之间交换数据的唯一途径**。

**下方通信示意图解析**（通信操作以红色标出；插图改编自 Culler、Singh、Gupta 教材）：

- 左侧灰框为 **线程 1 地址空间（Thread 1 address space）**，包含本地变量 **`X`**（Variable X）。线程 1 执行：
  - `send(X, 2, my_msg_id)`
  - 语义：将本地变量 `X` 的内容作为消息发送给线程 2，并为该消息打上标识符标签 `"my_msg_id"`。
- 右侧灰框为 **线程 2 地址空间（Thread 2 address space）**，包含本地变量 **`Y`**（注：原图框下文字误沿用了 `Variable X`，实际变量名为 `Y`）。线程 2 执行：
  - `recv(Y, 1, my_msg_id)`
  - 语义：接收来自线程 1 且标签为 `"my_msg_id"` 的消息，并将其内容存入本地变量 `Y` 中。
- 两条红色曲线箭头分别从两侧指向中央的红色圆点，形象表示消息通过显式的 `send`/`recv` 配对完成跨地址空间传递。

---

### Slide 40 · 消息传递（实现）：MPI 与集群/超算系统实例

![Slide 40：消息传递的软件实现 MPI 与硬件系统实例](/assets/slides/04_progmodels/slide-40.jpg)

**消息传递（实现）**（Message passing (implementation)）

- 最流行的软件库：**MPI**（Message Passing Interface，消息传递接口）。
- **硬件无需实现全系统范围的 Load/Store 指令**即可运行消息传递程序（只需具备收发消息的通信能力即可）：
  - 可以将大量商用通用计算机互联，构建出超大规模并行机器（消息传递正是**计算集群**的主流编程模型）。

**配图详解**：

- **左侧：IBM Blue Gene/P 超级计算机层级结构**（Image credit: IBM）：
  - **Chip（芯片）**：4 颗处理器，13.6 GF/s，8 MB EDRAM；
  - **Compute Card（计算卡）**：1 颗芯片、40 颗 DRAM，13.6 GF/s，2 或 4 GB DDR；
  - **Node Card（节点板）**：32 颗芯片（$4\times 4\times 2$）、32 张计算卡、0–2 张 I/O 卡，435 GF/s，高达 128 GB 内存；
  - **Rack（机柜）**：32 块节点板，14 TF/s，高达 4 TB 内存；
  - **Cabled（线缆互连）**：$8\times 8\times 16$ 拓扑；
  - **System（整机系统）**：72 个机柜，峰值 1 PF/s，总内存高达 288 TB。
- **右侧**：**工作站集群（InfiniBand 网络）**（Cluster of workstations, Infiniband network）的机架线缆实景图与 Blue Gene/P 机房照片。

---

### Slide 41 · 编程模型与机器类型之间的对应关系是模糊的

![Slide 41：编程模型与机器类型之间的灵活对应关系](/assets/slides/04_progmodels/slide-41.jpg)

**编程模型与机器类型之间的对应关系并不是一一锁死的**（The correspondence between programming models and machine types is fuzzy）

- **在硬件支持共享地址空间的机器上实现消息传递抽象非常常见**：
  - “发送消息” = 将数据拷贝到消息库的内存缓冲区中；
  - “接收消息” = 从消息库的内存缓冲区中把数据拷贝出来。
- **在硬件不支持共享地址空间的机器上，也可以（通过效率较低的软件方案）实现共享地址空间抽象**（即分布式共享内存 DSM）：
  - 将包含共享变量的所有虚拟内存页标记为无效（invalid）；
  - 当线程访问这些页面触发缺页异常时，**缺页处理程序（page-fault handler）** 自动发起相应的网络请求，从远端节点拉取页面数据。
- **请时刻牢记区分两个问题**：
  1. 什么是**编程模型**（用于描述程序的抽象）？
  2. 什么是**硬件实现**？

---

## 6. 数据并行模型与流式编程（Slides 42–53）

### Slide 42 · 章节导引：数据并行模型

![Slide 42：数据并行模型](/assets/slides/04_progmodels/slide-42.jpg)

**数据并行模型**（The data-parallel model）

---

### Slide 43 · 回顾：不同编程模型对程序施加的结构约束

![Slide 43：不同编程模型对程序施加的结构约束对比](/assets/slides/04_progmodels/slide-43.jpg)

**回顾：编程模型为程序施加结构**（Recall: programming models impose structure on programs）

- **共享地址空间：几乎没有结构约束**
  - 所有线程都可以读取和写入所有共享变量。
  - **陷阱**：由于底层实现的原因，并非所有读写操作的开销都相同（且这种开销差异在程序源代码文本中根本看不出来）。
- **消息传递：高度结构化的通信**
  - 一切通信都必须以显式消息的形式发生（阅读程序源码就能一眼看出通信发生在哪里）。
- **数据并行：非常严格的计算结构**
  - 程序对数据集合中的不同元素执行**完全相同的函数**。

---

### Slide 44 · 数据并行模型的历史演进与现代形式

![Slide 44：数据并行模型的历史演进与现代形式](/assets/slides/04_progmodels/slide-44.jpg)

**数据并行模型**（Data-parallel model）

- **历史形态**：对数组中的每个元素执行相同的单一操作
  - 与 20 世纪 80 年代的 SIMD 超级计算机硬件能力高度契合：
    - **Connection Machine（CM-1、CM-2）**：成千上万个处理器共享同一个指令译码单元；
    - **Cray 超级计算机**：向量处理器（vector processors）；
    - `add(A, B, n)` ← 这在硬件上直接就是一条作用于长度为 $n$ 的向量 $A$ 和 $B$ 的单条指令。
- **MATLAB 是另一个很好的例子**：`C = A + B`（其中 `A`、`B`、`C` 是等长向量）。
- **现代形态**：通常表现为 **SPMD 编程**
  - `map(function, collection)`
  - 将 `function` 独立地作用于 `collection` 中的每一个元素；
  - `function` 可以是一段相当复杂的逻辑序列（例如整个循环体）；
  - 同步在 `map` 结束时**隐式完成**（当 `function` 已作用于集合中所有元素后，`map` 返回）。

---

### Slide 45 · ISPC 中的数据并行：`absolute_value` 示例

![Slide 45：ISPC 中的数据并行——absolute_value 示例](/assets/slides/04_progmodels/slide-45.jpg)

**ISPC 中的数据并行**（Data parallelism in ISPC）

**ISPC 代码**：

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

**主程序 C++ 代码**：

```cpp
// main C++ code:
const int N = 1024;
float* x = new float[N];
float* y = new float[N];
// initialize N elements of x here
absolute_value(N, x, y);
```

**概念对应与精确辨析**：

- 将循环体视作上一页中的 **`function`**；
- 将 `foreach` 构造视作 **`map`**；
- 针对这段程序，将其理解为“把循环体映射到数组 `x` 和 `y` 的每一个元素上”是合情合理的；
- **但如果追求更精确的表述**：**“集合（collection）”并不是 ISPC 中的一等（first-class）语言概念**，它是由程序自身编写的数组索引逻辑隐式定义的。（ISPC 中并不存在语义为“把这段代码映射到该数组的所有元素上”的原生操作。）

---

### Slide 46 · ISPC 中的数据并行：`absolute_repeat` 示例

![Slide 46：ISPC 中的数据并行——absolute_repeat 示例](/assets/slides/04_progmodels/slide-46.jpg)

**ISPC 中的数据并行**（Data parallelism in ISPC）

**ISPC 代码**：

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

**主程序 C++ 代码**：

```cpp
// main C++ code:
const int N = 1024;
float* x = new float[N/2];
float* y = new float[N];
// initialize N/2 elements of x here
absolute_repeat(N/2, x, y);
```

**语义分析**：

- 将循环体视作 `function`，将 `foreach` 构造视作 `map`，集合则由数组索引逻辑隐式定义。
- **这也是一段完全合法的 ISPC 程序！**
- 它对 `x` 中的每个元素取绝对值，然后在输出数组 `y` 中连续重复写入两次（`y[2*i]` 与 `y[2*i+1]`）。
- （此时就不再那么容易把这段代码直观理解成“把循环体逐一映射到已有的等长集合上”了。）

---

### Slide 47 · ISPC 中的数据并行：`shift_negative` 与非确定性竞争

![Slide 47：ISPC 中的数据并行——shift_negative 的非确定性竞争问题](/assets/slides/04_progmodels/slide-47.jpg)

**ISPC 中的数据并行**（Data parallelism in ISPC）

**ISPC 代码**：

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

**主程序 C++ 代码**：

```cpp
// main C++ code:
const int N = 1024;
float* x = new float[N];
float* y = new float[N];
// initialize N elements of x
shift_negative(N, x, y);
```

**问题剖析**：

- 将循环体视作 `function`，`foreach` 视作 `map`，集合由数组索引逻辑隐式定义。
- **这段程序是非确定性的（non-deterministic）！**
  - 多个循环迭代可能同时向同一个内存位置写入数据（例如当 `x[i] < 0` 时，迭代 `i` 写入 `y[i-1]`，而迭代 `i-1` 若 `x[i-1] >= 0` 也会写入 `y[i-1]`）。
  - 数据并行模型（`foreach`）**并未规定各次迭代之间的执行顺序**。
  - 该模型也**不提供细粒度互斥/同步原语**，它本就不是为帮助程序员编写带有此类跨迭代竞争结构的程序而设计的。

---

### Slide 48 · 更“规范”的数据并行：流式编程模型（Stream Programming）

![Slide 48：更规范的数据并行——流式编程模型](/assets/slides/04_progmodels/slide-48.jpg)

**数据并行：一种更“规范”的表达方式**（Data parallelism: a more “proper” way）

**主程序（Main program）**：

```cpp
const int N = 1024;
stream<float> x(N); // define collection
stream<float> y(N); // define collection
// initialize N elements of x here

// map function absolute_value onto
// streams (collections) x, y
absolute_value(x, y);
```

**“核函数”定义（“Kernel” definition）**：

```cpp
void absolute_value(float x, float y)
{
    if (x < 0)
        y = -x;
    else
        y = x;
}
```

> 注：以上并非 ISPC 语法，而是课程中为阐述概念而虚构的示意语法。

**流式编程模型（Stream programming model）核心概念**：

- 以这种函数式形式表达的数据并行，有时被称为 **流式编程模型**。
- **流（Streams）**：元素的集合；集合中的各个元素可以被独立处理。
- **核函数（Kernels）**：**无副作用（side-effect-free）** 的函数，按元素粒度作用于集合之上。
- 可以把每次核函数调用的输入、输出与临时变量视为处于一个**完全私有的地址空间**之中。

---

### Slide 49 · 流式编程的优势：无副作用、预取与核融合

![Slide 49：流式编程的优势——无副作用、数据预取与核融合](/assets/slides/04_progmodels/slide-49.jpg)

**流式编程的优势**（Stream programming benefits）

**左侧代码与核融合变换示意图**：

上方源程序先调用 `foo` 将 `input` 流转换为中间流 `tmp`，再调用 `bar` 将 `tmp` 转换为 `output`：

```cpp
const int N = 1024;
stream<float> input(N);
stream<float> output(N);
stream<float> tmp(N);

foo(input, tmp);
bar(tmp, output);
```

中部数据流图展示了 `input` → 蓝色方块 `foo` → 中间流 `tmp` → 橙色方块 `bar` → `output` 的流水线；经粗黑色向下箭头（编译器优化）变换后，融合为单层并行循环：

```cpp
parallel_for(int i=0; i<N; i++)
{
    output[i] = bar(foo(input[x]));
}
```

（注：原课件图中此处笔误写作 `input[x]`，语义上即 `input[i]`。）

**右侧四大优势总结**：

1. **函数真正做到无副作用！**（不可能写出非确定性的竞态程序。）
2. **编译器完全掌握程序的数据流**：
   - 每次核函数调用的输入与输出均可预先确定：编译器可部署**数据预取（prefetching）**来**隐藏访存延迟（hide latency）**。
3. **生产者—消费者局部性（Producer-consumer locality）预先可知**：
   - 实现层可以将执行结构组织为：第一个核函数（`foo`）的输出**立即交由**第二个核函数（`bar`）处理。
   - （中间值 `tmp` 仅暂存在片上缓冲区/缓存中，**永远不必写回主存！大幅节省内存带宽！**）
4. **这些优化均由流式程序编译器负责完成**，需要依赖**全局程序分析（global program analysis）**。

---

### Slide 50 · 流式编程的缺陷：算子库膨胀与编译器优化难题

![Slide 50：流式编程的缺陷——算子库依赖与编译器优化困境](/assets/slides/04_progmodels/slide-50.jpg)

**流式编程的缺陷**（Stream programming drawbacks）

**左上角流式代码**：为了实现与右下角索引代码相同的行为，必须引入专门的 `stream_repeat` 算子：

```cpp
const int N = 1024;
stream<float> input(N/2);
stream<float> tmp(N);
stream<float> output(N);

// double length of stream by replicating
// all elements 2x
stream_repeat(2, input, tmp);

absolute_value(tmp, output);
```

**右侧说明与对比 ISPC 代码**：

- **需要庞大的算子库（library of operators）来描述复杂的数据流**（见左侧使用 `repeat` 算子以获得与下方索引代码相同的行为）。
- **我们的经验**：只能“祈祷（cross fingers）”编译器足够聪明，能够从左侧的流式程序自动优化生成下方这样高效的代码：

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

**左下角切身总结**：

- **根据我们的实践经验**：这是所有“纯正（proper）”数据并行 / 流式编程系统的**阿喀琉斯之踵（致命软肋）**——
- **“要是再多给我一个算子就好了”……**（“If I just had one more operator”...）

---

### Slide 51 · 聚集与散射（Gather / Scatter）：两大关键数据并行通信原语

![Slide 51：Gather 与 Scatter 两大关键数据并行通信原语](/assets/slides/04_progmodels/slide-51.jpg)

**Gather / Scatter：两大关键的数据并行通信原语**（Gather/scatter: two key data-parallel communication primitives）

本页左右对照展示了 **聚集（Gather）** 与 **散射（Scatter）** 在流式模型和 ISPC 中的等价写法：

**左侧：将 `absolute_value` 映射到由 `gather` 生成的流上**

```cpp
// 流式模型写法
const int N = 1024;
stream<float> input(N);
stream<int> indices;
stream<float> tmp_input(N);
stream<float> output(N);

stream_gather(input, indices, tmp_input);
absolute_value(tmp_input, output);
```

```c
// ISPC 等价写法（ISPC equivalent）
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

**右侧：先将 `absolute_value` 映射到输入流，再将结果 `scatter` 写出**

```cpp
// 流式模型写法
const int N = 1024;
stream<float> input(N);
stream<int> indices;
stream<float> tmp_output(N);
stream<float> output(N);

absolute_value(input, tmp_output);
stream_scatter(tmp_output, indices, output);
```

```c
// ISPC 等价写法（ISPC equivalent）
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

（注：原课件下方两段 ISPC 代码中存在小笔误，将 `uniform int N` 写作了 `uniform float N`，循环上界写作了小写 `n`，此处忠实保留原貌。）

---

### Slide 52 · Gather 向量指令的硬件机制与演进

![Slide 52：Gather 向量指令执行机制与硬件支持演进](/assets/slides/04_progmodels/slide-52.jpg)

**Gather 指令**（Gather instruction）

```c
gather(R1, R0, mem_base);
```

语义：**“根据索引向量 `R0` 指定的下标，从以 `mem_base` 为基地址的缓冲区中收集元素并存入结果向量 `R1`。”**

**图示详解**：

- 上排为内存中基地址为 `mem_base` 的数组，共 16 个槽位（下标 `0` 至 `15`），箭头标注 `mem_base` 指向元素 `0`。
- 下排左侧为 8 宽 **索引向量 `R0`**，内容依次为：`[3, 12, 4, 9, 9, 15, 13, 0]`。
- 下排右侧为 8 宽 **结果向量 `R1`**，黑色箭头展示了每个通道如何按 `R0` 索引从内存不连续位置抓取数据：
  - `R1[0] ← mem[3]`、`R1[1] ← mem[12]`、`R1[2] ← mem[4]`、`R1[3] ← mem[9]`、`R1[4] ← mem[9]`（注意 `mem[9]` 被两条箭头同时读入两个通道）、`R1[5] ← mem[15]`、`R1[6] ← mem[13]`、`R1[7] ← mem[0]`。

**硬件支持现状与演进**：

- **Gather** 指令自 **2013 年随 AVX2** 开始得到硬件支持；
- 但 **AVX2 并不支持 SIMD Scatter**（必须退化为标量循环逐个写出）；
- **Scatter** 指令在 **AVX-512** 中正式引入；
- **GPU** 上提供硬件级 Gather / Scatter 支持（但与连续向量的 Load/Store 相比，Gather/Scatter 依然是代价高昂的操作）。

---

### Slide 53 · 数据并行模型总结

![Slide 53：数据并行模型总结](/assets/slides/04_progmodels/slide-53.jpg)

**总结：数据并行模型**（Summary: data-parallel model）

- 数据并行的本质在于**施加严格的程序结构**，以简化编程并支持高级编译器优化。
- **基本结构**：将一个函数映射到庞大的数据集合上：
  - **函数式特征**：无副作用执行；
  - **不同函数调用之间无通信**（从而允许运行时以任意顺序调度各次调用，包括完全并行调度）。
- 在实践中，许多简单程序确实遵循这一模式。
- **但是……许多现代面向高性能的数据并行语言并不严格强制执行这一纯函数结构**：
  - 例如 **ISPC、OpenCL、CUDA** 等；
  - 它们选择了**命令式 C 风格语法的灵活性与熟悉度**，而非更函数式形式的安全性——这正是它们获得广泛普及的关键所在；
  - **课程观点（Opinion）**：函数式思维固然很好，但编程系统施加结构的初衷应当是**促进高性能实现，而不是束缚高性能实现**。

---

## 7. 三大模型对比、混合实践与异构超算架构（Slides 54–58）

### Slide 54 · 三大并行编程模型全景对比

![Slide 54：三大并行编程模型核心特性对比](/assets/slides/04_progmodels/slide-54.jpg)

**三种并行编程模型**（Three parallel programming models）

- **共享地址空间（Shared address space）**：
  - 通信是**非结构化**的，隐含在内存加载与存储指令之中；
  - 编程方式非常自然，但也极易“搬起石头砸自己的脚（shoot yourself in the foot）”；
  - 程序可能功能正确，但性能表现却很差。
- **消息传递（Message passing）**：
  - 将一切通信结构化为显式的**消息**；
  - 写出第一个能正确运行的程序通常比共享地址空间更费力；
  - 但这种显式结构往往非常有助于你写出**第一个既正确又具备良好可扩展性的程序**。
- **数据并行（Data parallel）**：
  - 将计算组织为对一个数据集合执行的庞大 **“map”** 操作；
  - 假设存在一个用于读取输入和写回结果的共享地址空间，但模型**严格限制 `map` 各次迭代之间的通信**（目标：保持各迭代的独立处理能力）；
  - 现代具体实现（如 ISPC/CUDA）通常**鼓励而非强制**这一结构。

---

### Slide 55 · 现代工程实践：混合编程模型

![Slide 55：现代工程实践——混合编程模型](/assets/slides/04_progmodels/slide-55.jpg)

**现代实践：混合编程模型**（Modern practice: mixed programming models）

- **在集群的单个多核节点内部使用共享地址空间编程，而在节点之间使用消息传递**：
  - 这在工程实践中**非常、非常常见**；
  - 在能够高效实现共享地址空间的尺度（单节点内）享受其编程便利性，在跨节点尺度则要求显式通信。
- **类数据并行编程模型在核函数（kernels）内部也支持共享内存风格的同步原语**：
  - 允许受限形式的迭代间通信（例如 **CUDA、OpenCL**）。
- **后续课程预告**：CUDA / OpenCL 利用**数据并行模型**扩展到海量核心，同时在运行于同一核心上的线程之间采用**共享地址空间模型**以便彼此通信。

---

### Slide 56 · 洛斯阿拉莫斯国家实验室 Roadrunner 异构节点架构

![Slide 56：LANL Roadrunner 异构超算节点架构图](/assets/slides/04_progmodels/slide-56.jpg)

**洛斯阿拉莫斯国家实验室：Roadrunner**（Los Alamos National Laboratory: Roadrunner）

- 2008 年全球最快的超级计算机（如今早已不是）。
- **3,240 个节点构成的集群，采用异构节点设计**（Heterogeneous nodes）。

**单集群节点（Cluster Node）内部架构详解**：

- **右侧通用宿主机部分**：2 颗双核 **AMD CPU**（每颗含 `Core 1`、`Core 2`），共享一块 **16 GB 内存（地址空间）**。
- **左侧异构加速部分**：4 颗 **IBM Cell CPU**，每颗包含 8 个核心（`Core 1` 至 `Core 8`），且**每颗 Cell CPU 各自挂接一块独立的 4 GB 内存（地址空间）**。
- 4 颗 Cell CPU 的内存总线与右侧 AMD CPU 的内存互连相连，整个节点再通过底部接口连入全局 **网络（Network）**。
- 这种多层次、多独立地址空间的异构硬件架构，迫使程序员在不同层级组合使用多种编程模型。

---

### Slide 57 · 劳伦斯利弗莫尔国家实验室 El Capitan 异构计算节点深度解析

![Slide 57：LLNL El Capitan 计算节点（HPE Cray EX255a）详细架构图](/assets/slides/04_progmodels/slide-57.jpg)

**劳伦斯利弗莫尔国家实验室：El Capitan**

- 2025 年全球最快的超级计算机（现居 LineShine 之后位列第二）。
- **11,424 节点集群，采用异构节点（AMD MI300A + EPYC）**。

**El Capitan 计算节点架构详解（HPE Cray EX255a — 共 11,520 个节点中的 1 个）**：
> 节点总览：**4 × AMD Instinct MI300A APU · 96 个 Zen 4 核心 · 912 个计算单元（CUs） · 512 GB 统一 HBM3 内存 · 4 × Slingshot 网卡（100 GB/s 注入带宽）**

- **4 颗完全对称的 AMD Instinct MI300A APU**，每颗内部集成了：
  - **Zen 4 CPU**：24 核心 / 3 个 CCD（`CCD 1`、`CCD 2`、`CCD 3`，每个 CCD 含 8 个核心方块）；
  - **CDNA 3 GPU**：6 个 XCD / 共 228 个 CU（每个 `XCD` 含 `38 CU`）；
  - **128 GB HBM3**：**CPU 与 GPU 共享统一地址空间（Unified Address Space）**，显存带宽高达 **5.3 TB/s**。
- **节点内全互连**：4 颗 APU 底部接入 **AMD Infinity Fabric**——支持**缓存一致性（cache-coherent）**的 4 路全互连（all-to-all），构成**整个计算节点的统一地址空间（unified node address space）**。
- **节点间网络**：4 颗 APU 各自连接 1 张 **HPE Slingshot 200 Gb/s NIC**（共 4 张网卡），统一汇入外部 **HPE Slingshot-11 网络（蜻蜓拓扑，dragonfly）**。

> 来源标注：*Source: LLNL, Using El Capitan Systems — Hardware Overview*。

---

### Slide 58 · 编程模型与体系结构总结

![Slide 58：编程模型与硬件体系结构总结](/assets/slides/04_progmodels/slide-58.jpg)

**总结**（Summary）

- **编程模型提供了思考并行程序组织方式的框架**，它们提供的抽象可以容纳多种不同的底层实现。
- **这些抽象所施加的限制，旨在反映并行化与通信开销的客观硬件现实**：
  - **共享地址空间机器**：硬件支持任意处理器访问任意内存地址；
  - **消息传递机器**：可能具备专门用于加速消息发送、接收与缓冲的硬件支持；
  - 我们希望将 **“抽象距离（abstraction distance）”** 保持在较低水平，以使程序具备**可预测的性能**，同时又要保持足够高的抽象层级，以换取代码的**灵活性与可移植性**。
- **在工程实践中，你需要具备用多种视角思考问题的能力**：
  - 现代机器在不同尺度上提供不同类型的通信机制；
  - 不同尺度下最契合硬件的编程模型各不相同；
  - 进行深度性能优化时，往往要求你深入思考**底层实现**，而不仅仅停留在**抽象层面**。

---

## 8. 硬件微架构回顾与操作系统线程调度思考实验（Slides 59–63）

### Slide 59 · 回顾：四核 8 宽 SIMD 处理器

![Slide 59：回顾——四核 8 宽 SIMD 处理器](/assets/slides/04_progmodels/slide-59.jpg)

**回顾：四个 8 宽 SIMD 核心**（Review: four, 8-wide SIMD cores）

- **观察**：程序必须执行大量**相同循环体**的迭代。
- **优化**：在多个循环迭代的执行过程中**共享同一条指令流**（单指令多数据 = **SIMD**）。

**左侧 `forall` 伪代码**：

```cpp
void sinx(int N, int terms, float* x, float* result)
{
    // declare independent loop iterations
    forall (int i from 0 to N-1)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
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

**右侧处理器微架构图解**：

> **我的四核 SIMD 处理器**：在**每个核心**上，每个时钟周期从一条指令流中执行 **1 条 8 宽 SIMD 指令**。

- 芯片包含 **4 个核心**，每个核心内部由以下部件组成：
  - 1 个橙色 **取指/译码单元（Fetch/Decode）**；
  - 8 个黄色算术逻辑单元（排成 $2\times 4$ 阵列，构成 8 宽 SIMD 执行通道）；
  - 1 个蓝灰色 **执行上下文（Execution Context）**（保存该指令流的寄存器状态等）。

---

### Slide 60 · 回顾：四核多线程 SIMD 处理器

![Slide 60：回顾——四核多线程 SIMD 处理器](/assets/slides/04_progmodels/slide-60.jpg)

**回顾：四个多线程 SIMD 核心**（Review: four SIMD, multi-threaded cores）

- **观察**：内存访问操作具有极长的延迟（very long latency）。
- **解决方案**：在等待某次迭代加载数据的过程中，通过**执行其他迭代的算术指令来隐藏访存延迟**。

**左侧代码高亮标注**：

- 红圈标出 `x[i]`，箭头指向 **`Memory load`**（内存加载）；
- 红圈标出 `result[i]`，箭头指向 **`Memory store`**（内存存储）。
- 完整代码结构与 Slide 59 相同。

**右侧处理器微架构图解**：

> **我的多线程、四核 SIMD 处理器**：在**每个核心**上，每个时钟周期从一条指令流中执行 1 条 SIMD 指令；但当遇到停顿（stall）时，**可以切换到另一条指令流继续执行**。

- 与 Slide 59 相比，4 个核心中每个核心依然只有 1 个 **取指/译码单元** 和 8 个黄色 SIMD 执行单元，但底部配备了 **2 个独立的蓝灰色执行上下文（Execution Context）**，支持硬件级 2 路多线程快速切换以掩盖长延迟访存停顿。

---

### Slide 61 · 总结：四核超标量多线程 SIMD 处理器

![Slide 61：总结——四核超标量、多线程、SIMD 处理器](/assets/slides/04_progmodels/slide-61.jpg)

**总结：四个超标量、SIMD、多线程核心**（Summary: four superscalar, SIMD, multi-threaded cores）

> **我的多线程、超标量、四核 SIMD 处理器**：在**每个核心**上，每个时钟周期可从同一条指令流中**最多执行两条指令**（本例中为：**1 条 SIMD 指令 + 1 条标量指令**）。当遇到停顿时，处理器可切换去执行另一条指令流。

**四核微架构图解**：

- 芯片包含 **4 个完全相同的核心**，每个核心内部包含：
  - **2 个**橙色 **取指/译码单元（Fetch/Decode）**（支持双发射超标量）；
  - 左侧 1 个标量执行单元 **`Exec 1`** + 右侧 8 宽向量执行单元 **`SIMD Exec 2`**（8 个黄色 ALU 方块）；
  - 底部 **2 个**蓝灰色 **执行上下文（Execution Context）**（2 路硬件多线程）。

---

### Slide 62 · 融会贯通：完整四核处理器的片上缓存与互连架构

![Slide 62：融会贯通——带多级缓存、片上互连与内存控制器的完整四核处理器](/assets/slides/04_progmodels/slide-62.jpg)

**融会贯通**（Connecting it all together）

**我们的简化四核处理器规格**：
> **4 个核心，每核 2 路多线程（片上同一时刻最多 8 个活跃线程），每核每时钟周期最多发射 2 条指令（其中 1 条为 8 宽 SIMD 指令）。**

**完整芯片微架构图解（虚线框表示单颗处理器芯片边界）**：

- **4 个对称核心**：每个核心除包含 Slide 61 中的双 Fetch/Decode、`Exec 1`、8 宽 `SIMD Exec 2` 及 2 个 `Execution Context` 外，下方还集成了私有 **`L1 Cache`** 与私有 **`L2 Cache`**；
- **片上互连（On-chip interconnect）**：粗黑总线将 4 个核心的私有缓存连接在一起；
- **片上共享缓存与内存接口**：互连网络下方接入大容量共享 **`L3 Cache`** 以及集成 **`Memory Controller`**（内存控制器）；
- **片外通道**：内存控制器向下伸出黑色箭头，标注为 **内存总线（Memory Bus，通往 DRAM）**。

---

### Slide 63 · 思考实验：操作系统如何将 pthreads 映射到硬件执行上下文

![Slide 63：思考实验——操作系统将 pthreads 映射到处理器执行上下文](/assets/slides/04_progmodels/slide-63.jpg)

**思考实验**（Thought experiment）

- 假设你编写了一个 C 语言应用程序，派生了 **2 个 `pthread`**。
- 该程序运行在下图所示的处理器上：
  - **2 个核心**，每核 **2 个执行上下文**（全芯片共 4 个硬件执行上下文），每核每时钟周期最多执行 2 条指令（原课件漏印“two”一词），其中 1 条为 **8 宽 SIMD 指令**。
  - （右下角示意图展示了两核处理器，每核含 2 个 Fetch/Decode、`Exec 1`、8 宽 `SIMD Exec 2` 及 2 个 `Execution Context`。）

**三个递进思考题**：

1. **问题**：“谁”负责将你创建的 pthreads 映射到处理器的硬件线程执行上下文上？
   - **答案（红字标出）**：**操作系统（the operating system）**。
2. **问题**：如果你是操作系统，你会如何把这 **2 个线程** 分配到 **4 个可用的执行上下文** 中？
   - *要点提示*：应将两个线程分别调度到 **2 个不同的物理核心**（每核各放 1 个），而非挤在同一个核心的两个上下文中——这样两个线程才能独占各自的取指/译码与执行单元，获得双倍真实算力，而不必竞争同一核心的流水线资源。
3. **延伸问题**：如果你的 C 程序派生了 **5 个 `pthread`**，你又会如何将它们分配到这 4 个执行上下文中？
   - *要点提示*：由于软件线程数（5）超过了芯片硬件执行上下文总数（4），操作系统必须通过**时间片轮转与上下文切换（time-slicing / context switching）** 在 4 个硬件上下文上分时复用这 5 个线程（例如先将 4 个线程分别映射到 4 个硬件上下文，待时间片到期或某线程阻塞时，将其寄存器状态换出到内存并换入第 5 个线程），从而在抽象层面维持 5 个并发线程同时推进的假象。
