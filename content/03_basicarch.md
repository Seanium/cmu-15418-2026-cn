本讲系统梳理现代多核处理器微架构的四个核心基础概念：其中两个关于**并行执行**（多核复制与 SIMD 向量化执行），另外两个关于**访存挑战**（访存延迟隐藏与访存带宽限制）。理解这些底层硬件机制，是分析与优化并行程序性能、判断特定工作负载能否受益于并行硬件的前提。

---

## 一、第一部分：并行执行（Parallel Execution）

### 1.1 基准示例程序与标量单核执行

我们以一个计算数组逐元素正弦值的 C 函数 `sinx` 作为贯穿本讲的示例程序。该函数利用泰勒级数展开：

$$\sin(x) = x - \frac{x^3}{3!} + \frac{x^5}{5!} - \frac{x^7}{7!} + \cdots$$

对长度为 $N$ 的浮点数组 `x` 中的每个元素计算 $\sin(x_i)$ 并写入 `result[i]`：

```c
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

将上述标量程序编译为机器指令后，每个数组元素 `x[i]` 到 `result[i]` 的计算被翻译为一段按序执行的标量指令流（操作 32 位标量浮点寄存器）：

```asm
ld   r0, addr[r1]
mul  r1, r0, r0
mul  r1, r1, r0
...
...
...
...
...
...
st   addr[r2], r0
```

在一个最简化的标量处理器核心上，微架构主要由三大部件组成：**取指/译码单元（Fetch/Decode）**、**执行上下文（Execution Context，包含程序计数器 PC 与寄存器文件）**以及**算术逻辑单元（ALU / Execute）**。该简单处理器每个时钟周期仅执行一条指令：PC 依次从 `ld r0, addr[r1]` 推进到 `mul r1, r0, r0`、`mul r1, r1, r0`，直至 `st addr[r2], r0` 完成该元素的写回。

### 1.2 回顾：超标量处理器与指令级并行（ILP）

回顾上一讲的**指令级并行（Instruction-Level Parallelism, ILP）**：**超标量处理器（Superscalar Processor）**在单个执行上下文内部配置多个取指/译码前端（`Fetch/Decode 1`、`Fetch/Decode 2`）与多个执行单元（`Exec 1`、`Exec 2`），试图在单指令流中每个时钟周期译码并执行两条（或更多条）相互独立的指令。

然而，在 `sinx` 的上述代码片段中：
- `ld r0, addr[r1]` 加载 `x[i]` 到 `r0`；
- `mul r1, r0, r0` 依赖 `r0` 的加载结果；
- `mul r1, r1, r0` 依赖上一条 `mul` 写入的 `r1`。

在这一程序区域内存在严格的数据依赖链，**不存在可挖掘的 ILP**，超标量硬件的第二个执行槽只能空转。

回顾多核时代之前的单核处理器（如 Intel Pentium 4 芯片裸片所示），处理器设计者将绝大多数芯片晶体管投入到加速**单条指令流**的复杂控制与缓冲结构中：
- **大容量数据缓存（Data Cache）**；
- **复杂的乱序执行控制逻辑（Out-of-Order Control Logic）**；
- **精密的分支预测器（Fancy Branch Predictor）**；
- **硬件内存预取器（Memory Pre-fetcher）**。

在当时的摩尔定律与登纳德缩放红利下，更多晶体管意味着更大的缓存、更智能的乱序/预测逻辑，同时晶体管尺寸微缩也带来了更高的主频。

---

## 二、核心思想一：多核处理（Multi-Core Era）

随着单核频率与 ILP 收益逼近物理与功耗极限，处理器架构进入**多核时代**。

### 2.1 用晶体管预算复制核心而非堆砌单核复杂度

**思想 #1（Idea #1）**：将持续增长的晶体管数量用于**在单颗芯片上集成更多处理器核心（Cores）**，而不是继续投入晶体管去堆砌更复杂的单指令流加速逻辑（例如更深的乱序执行与激进推测执行）。

以**双核处理器（Two Cores）**为例，芯片上拥有两套独立的 `Fetch/Decode` + `Execution Context` + `ALU`，可以同时并行计算两个数组元素 `x[i] -> result[i]` 与 `x[j] -> result[j]`：

- **简化单核的代价与多核收益**：由于单个核心更简单，每个核心执行单条指令流的速度可能慢于原先那颗复杂的“豪华大核”（例如仅为原大核的 $0.75\times$ 速度）。
- **双核聚合潜能**：但芯片现在拥有两个核心，理论总吞吐达到 $2 \times 0.75 = 1.5\times$，具备显著的加速潜力。

### 2.2 软件显式表达并行的必要性

硬件多核并不能自动加速未修改的串行代码。直接用 `gcc` 编译最初的串行 `sinx` 程序，它只会在其中一个核心上以**单线程**运行。如果每个简化核心的速度仅为原先单核的 $0.75\times$，该串行程序获得的“加速比”反而是 $0.75\times$（即运行变慢了）。

为了利用双核处理器，程序员必须显式表达线程级并行，例如使用 **POSIX Threads（`pthreads`）** API 将数组划分为两半，由两个线程并发执行：

```c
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
       value += sign * numer / denom 
       numer *= x[i] * x[i]; 
       denom *= (2*j+2) * (2*j+3); 
       sign *= -1; 
      } 
      result[i] = value; 
   } 
}

typedef struct { 
   int N; 
   int terms; 
   float* x; 
   float* result; 
} my_args; 

void parallel_sinx(int N, int terms, float* x, float* result) 
{ 
    pthread_t thread_id; 
    my_args args; 
    args.N = N/2; 
    args.terms = terms; 
    args.x = x; 
    args.result = result; 
    pthread_create(&thread_id, NULL, my_thread_start, &args); // launch thread   
    sinx(N - args.N, terms, x + args.N, result + args.N); // do work 
    pthread_join(thread_id, NULL); 
} 

void my_thread_start(void* thread_arg) 
{ 
   my_args* thread_args = (my_args*)thread_arg; 
   sinx(args->N, args->terms, args->x, args->result); // do work 
}
```

<div class="callout" markdown="1">
**代码说明**：原课件第 16 页（以及第 74、75 页复习代码）保留了 `my_thread_start` 中将形参解包为 `thread_args` 后调用 `args->...` 的笔误，且循环内少一处分号；在实际编译的 C 代码中，函数签名应返回 `void*` 且参数引用应统一为 `thread_args->N` 等。此处按课件原貌忠实保留。
</div>

### 2.3 数据并行语言抽象与多核扩展实例

除了手动编写底层的 `pthread_create` / `pthread_join`，我们也可以在一种假想的数据并行语言中通过 `forall` 关键字声明**循环各次迭代彼此独立**：

```c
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
       value += sign * numer / denom; 
       numer *= x[i] * x[i]; 
       denom *= (2*j+2) * (2*j+3); 
       sign *= -1; 
      } 
      result[i] = value; 
   } 
}
```

当程序员向编译器显式声明迭代独立性后，编译器即可自动生成多线程并行代码，并无缝扩展到更多核心：
- **四核（Four Cores）**：并行计算 4 个数组元素（4 条同时执行的指令流）。
- **十六核（Sixteen Cores）**：并行计算 16 个数组元素（16 条同时执行的指令流）。

现代商用芯片的核心规模已经远远超过这一抽象示例：

| 处理器芯片（年份） | 核心规模与异构配置 |
| :--- | :--- |
| **Intel Arrow Lake (2025)** | 20 个 CPU 核心（8 个性能核 Performance + 12 个能效核 Efficiency） |
| **Apple M4 (2024)** | 10 个 CPU 核心（4 个性能核 + 6 个能效核）+ 10 个 GPU 核心 |
| **NVIDIA B200 GPU (2025)** | 144 个流式多处理器（SM），共计 18,944 个“CUDA 核心” |

---

## 三、核心思想二：SIMD 向量化执行与控制流分歧

### 3.1 通过共享指令流摊薄控制开销

重新审视上面的 `forall` 版 `sinx` 程序，它还有一个极其关键的结构特征：**并行性存在于循环的各个迭代之间，且所有迭代执行的指令序列完全相同**——都在对单个输入浮点数求 $\sin(x)$。

**思想 #2（Idea #2）**：增加 ALU 数量以提升算力，同时**将管理单条指令流的硬件成本与复杂度均摊（Amortize）到多个 ALU 上**。

这就是 **SIMD（Single Instruction, Multiple Data，单指令多数据）**处理模式：
- 核心内仅需一套 `Fetch/Decode` 单元和一套扩展后的 `Execution Context`（向量寄存器文件）；
- 同一条指令被同时广播给 8 个 ALU（`ALU 0` 至 `ALU 7`）；
- 所有 ALU 在同一时钟周期并行对各自通道的数据执行相同运算。

### 3.2 从标量代码到 AVX 向量内联函数（Intrinsics）

回顾原始标量程序，编译后的标量指令（`ld r0`、`mul r1, r0, r0`、`st`）每次在 32 位标量寄存器上处理 1 个数组元素。

在现代 x86 CPU 上，C 程序员可以使用 **AVX 内联函数（Intrinsics）**直接操控 256 位向量寄存器（`__m256`，可同时容纳 8 个 32 位单精度 `float`），每次循环步进 `i += 8`，同时计算 8 个元素的正弦值：

```c
#include <immintrin.h> 
void sinx(int N, int terms, float* x, float* result) 
{ 
   float three_fact = 6;  // 3! 
   for (int i=0; i<N; i+=8) 
   { 
       __m256 origx = _mm256_load_ps(&x[i]); 
    __m256 value = origx; 
    __m256 numer = _mm256_mul_ps(origx, _mm256_mul_ps(origx, origx)); 
    __m256 denom = _mm256_broadcast_ss(&three_fact); 
    int sign = -1; 
    for (int j=1; j<=terms; j++) 
    {  
       // value += sign * numer / denom 
       __m256 tmp = _mm256_div_ps(_mm256_mul_ps(_mm256_set1ps(sign), numer), denom); 
       value = _mm256_add_ps(value, tmp); 
       numer = _mm256_mul_ps(numer, _mm256_mul_ps(origx, origx)); 
       denom = _mm256_mul_ps(denom, _mm256_broadcast_ss((2*j+2) * (2*j+3))); 
       sign *= -1; 
      } 
      _mm256_store_ps(&result[i], value); 
   } 
}
```

<div class="callout" markdown="1">
**课件代码说明**：以上严格保留课件第 28 页代码原貌（第 29 页同步将 `_mm256_set1ps(sign)` 写作 `_mm256_broadcast_ss(sign)` 且将参数名写作 `sinx`）。在标准 Intel AVX C Intrinsics 中，广播标量浮点数的接口为 `_mm256_set1_ps(float)`，而 `_mm256_broadcast_ss(float const*)` 接受指向浮点数的指针。
</div>

该向量程序编译后生成真正的 SIMD 向量机器指令，操作 256 位向量寄存器（课件汇编示意写作 `vloadps` / `vmulps` / `vstoreps` 与 `xmm` 寄存器，实际 AVX 256 位架构寄存器为 `ymm0`–`ymm15`），单条指令即可并行处理 8 个数组元素：

```asm
vloadps   xmm0, addr[r1]
vmulps    xmm1, xmm0, xmm0
vmulps    xmm1, xmm1, xmm0
...
...
...
...
...
...
vstoreps  addr[xmm2], xmm0
```

将**多核（Idea #1）**与 **SIMD（Idea #2）**叠加：一颗 **16 核、每核 8 宽 SIMD** 的处理器芯片共拥有 **128 个 ALU**，运行 **16 条同时执行的指令流**，每个时钟周期可并行处理 **128 个数组元素**。同时，采用 `forall` 这样的数据并行抽象，使得编译器能够同时知晓“迭代间相互独立”和“大量数据执行同一循环体”，从而自动生成兼顾**跨核多线程**与**核内 SIMD 向量指令**的高效代码。

### 3.3 条件分支执行与 SIMD 掩码（Masking）

当数据并行代码包含条件分支（`if / else`）时，SIMD 硬件如何处理？考虑对输入数组 `A` 的每个元素执行如下逻辑并输出至 `result`：

```c
// <unconditional code>
float x = A[i];

if (x > 0) {
    float tmp = exp(x, 5.f);
    tmp *= kMyConst1;
    x = tmp + kMyConst2;
} else {
    float tmp = kMyConst1;
    x = 2.f * tmp;
}

// <resume unconditional code>
result[i] = x;
```

假设 8 个 SIMD ALU 同时处理 8 个元素，条件 `x > 0` 的求值结果在 8 条通道上依次为 `T, T, F, T, F, F, F, F`（3 个通道为真，5 个通道为假）。由于 8 个 ALU 共享同一条指令流，处理器无法让不同 ALU 同时取不同的指令，只能采用**掩码执行（Predication / Masking）**：

1. **执行 `if` 分支**：广播 `if` 分支的 3 条指令到全部 8 个 ALU，仅保留掩码为 `T` 的 ALU 1、ALU 2、ALU 4 的输出结果，**屏蔽（丢弃）其余 5 个 ALU 的输出**；
2. **执行 `else` 分支**：反转掩码，广播 `else` 分支的 2 条指令到全部 8 个 ALU，仅保留掩码为 `F` 的 5 个 ALU 的输出，**屏蔽 ALU 1、ALU 2、ALU 4 的输出**；
3. **分支汇合之后**：恢复全 1 掩码，在 `<resume unconditional code>` 处（`result[i] = x;`）重新以全 8 个 ALU 的满性能继续执行。

![课件 Slide 34：8 宽 SIMD 条件分支的掩码执行示意图。当条件 x > 0 在 8 条通道上求值为 T, T, F, T, F, F, F, F 时，执行 if 分支期间有 5 个 ALU 被红色叉号屏蔽，执行 else 分支期间有 3 个 ALU 被屏蔽；并非所有 ALU 都在做有效工作，最坏情况下仅能发挥 1/8 的峰值性能。](/assets/images/03_basicarch_s34.png)

由此可见，条件分支期间并非所有 ALU 都在做有效功——在最坏情况下（例如 8 条通道中仅 1 条进入极长分支），8 宽 SIMD 仅能达到 **$1/8$ 的峰值算力**。

### 3.4 关键术语：指令流一致性 vs 分歧执行

- **指令流一致性（Instruction Stream Coherence / Coherent Execution）**：同一指令序列适用于所有被同时操作的数据元素。
  - 指令流一致性是高效利用 **SIMD** 计算资源的必要条件；
  - 指令流一致性**不是**高效利用**多核**并行化的必要条件，因为每个核心都拥有独立的取指/译码器，可以并行执行完全不同的指令流。
- **分歧执行（Divergent Execution）**：缺乏指令流一致性的状态（同一 SIMD 向量组内的不同元素走向不同的控制流路径）。
- **重要辨析**：切勿将“指令流一致性（Instruction Stream Coherence）”与课程后续核心主题**“缓存一致性（Cache Coherence）”**相混淆。

### 3.5 现代 CPU 显式 SIMD vs 现代 GPU 隐式 SIMD

#### 现代 CPU 上的显式 SIMD（Explicit SIMD）
- **指令集宽度**：SSE 指令为 128 位运算（$4 \times 32$ 位单精度或 $2 \times 64$ 位双精度）；AVX 指令为 256 位运算（$8 \times 32$ 位或 $4 \times 64$ 位）。
- **编译期向量化**：向量指令由编译器在编译期生成，来源有三：
  1. 程序员通过内联函数（Intrinsics）显式指定；
  2. 程序员借助并行语言语义（如 `forall`）显式传达；
  3. 编译器对循环做自动依赖分析推断（难题——即便最顶级的编译器在任意 C/C++ 代码上也表现不佳）。
- **为何称“显式 SIMD”**：SIMD 并行化在**编译期**完成，反汇编二进制程序可以直接看到 `vstoreps`、`vmulps` 等向量指令。

![课件 Slide 39：Intel Core i9 (Coffee Lake) 架构示意图及 CMU 校内实验机器配置。芯片包含 8 个核心，每个核心拥有 1 套取指/译码单元、8 个 SIMD ALU（对应 AVX2 向量指令）与 1 套执行上下文。右侧列出 CMU 校内机器参数：GHC 机器为 4 核 × 8 宽 SIMD；GHC 5207（旧 GHC 3000）为 6 核 × 4 宽 SIMD；latedays 集群 CPU 为 6 核 × 8 宽 SIMD。](/assets/images/03_basicarch_s39.png)

#### 现代 GPU 上的隐式 SIMD（Implicit SIMD）
- **运行期硬件向量化**：编译器生成的是**标量二进制代码**（标量指令），但处理器硬件接口本身就是数据并行的——**永远将程序的 $N$ 个实例捆绑在一起同时运行**：
  ```c
  execute(my_function, N)  // execute my_function N times
  ```
- **硬件负责锁步执行**：由硬件（而非编译器）负责在 SIMD ALU 上同时执行来自多个程序实例的相同指令，分别操作各自的数据。
- **更宽的 SIMD 宽度与更严重的分歧代价**：现代 GPU 的 SIMD 宽度通常在 **8 到 32** 之间（例如 NVIDIA GTX 480 拥有 15 个核心，每核 32 个 SIMD ALU，峰值 1.3 TFLOPS）。在 32 宽 SIMD 上，控制流分歧会成为严重性能瓶颈——编写糟糕的代码可能仅能发挥机器峰值算力的 **$1/32$**！

### 3.6 并行执行机制阶段总结

现代处理器中同时存在三种层次的并行执行机制：

| 并行形态 | 作用域 | 并行粒度与机制 | 并行性发现与表达方式 |
| :--- | :--- | :--- | :--- |
| **多核（Multi-Core）** | 跨核心 | **线程级并行（TLP）**：每个核心同时执行完全不同的指令流 | 软件显式决定何时创建线程（如 `pthreads` API） |
| **SIMD 向量化** | 核心内部 | **数据级并行**：多个 ALU 受同一条指令流控制，摊薄控制开销 | 编译期显式 SIMD 或硬件运行期隐式 SIMD；无依赖性须在执行前已知（通常由程序员声明，或高级编译器循环分析推断） |
| **超标量（Superscalar）** | 核心内部 | **指令级并行（ILP）**：同一指令流内多条独立指令并行执行 | 硬件在运行期自动动态发现，对程序员透明（深入微架构细节见 CMU 18-447） |

---

## 四、第二部分：访问内存（Accessing Memory）

仅仅把算力做大远远不够。在真实处理器中，**内存访问**往往成为决定实际吞吐的第一瓶颈。

### 4.1 核心术语：访存延迟与访存带宽

- **访存延迟（Memory Latency）**：处理器发出的单次访存请求（如 `load`、`store`）从发起到被内存系统服务完成所经历的时间，例如 **100 个时钟周期**或 **100 纳秒（nsec）**。
- **访存带宽（Memory Bandwidth）**：内存系统向处理器持续提供数据的速率，例如 **20 GB/s**。

#### 现实世界类比：匹兹堡到纽约的大规模数据搬运
假设需要把海量数据从匹兹堡（Pittsburgh）数据中心搬运到约 370 英里外的纽约（New York）：
- 若通过 25 MB/s 的网络链路传输：
  - 传输 $10^{11}\text{ B}$ 需要 $10^{11} / (25\times 10^6) \approx 4000\text{ s} \approx 1.1\text{ 小时}$（注：原课件第 44 页标题标为 `100 PB`，公式写成 `1e+11B / 25mb/s = 1.1 hours`，实际 $10^{11}\text{ B} = 100\text{ GB}$）；
  - 传输 **1 EB**（$10^{18}\text{ B}$）需要 $10^{18}\text{ B} / (25\text{ MB/s}) \approx \mathbf{1,267\text{ 年}}$！
- 若使用 **AWS Snowmobile** 集装箱卡车直接装载百 PB 级硬盘沿公路运输：单程耗时约 **6.5 小时**（延迟极高），但等效数据吞吐带宽远超普通网络链路。这直观地揭示了**高延迟（Latency）**与**高带宽（Bandwidth）**是两个相互正交的物理指标。

### 4.2 处理器停顿（Stalls）、缓存与硬件预取

当指令流中的下一条指令因**依赖前面尚未完成的指令**而无法执行时，处理器便发生**停顿（Stall）**。访问主存是导致停顿的最主要来源：

```asm
ld  r0, mem[r2]
ld  r1, mem[r3]
add r0, r0, r1
```

在 `mem[r2]` 和 `mem[r3]` 的数据尚未从主存返回前，`add r0, r0, r1` 必须停顿等待；而一次主存访问的延迟高达**数百个时钟周期**。

传统 CPU 采用两种机制缓解访存停顿：

1. **多级缓存（Caches）——降低延迟（Latency Reduction）**
   - 典型多核 CPU 层次结构：每个核心私有 **L1 缓存（32 KB）**与 **L2 缓存（256 KB）**，多核共享 **L3 缓存（8 MB）**，经由 **25 GB/s** 内存总线连接 **DDR3 DRAM（GB 级）**。
   - 当工作集驻留在缓存中时，处理器能以极低延迟访问数据，显著**缩短停顿时长**；同时片上缓存也为 CPU 提供了远高于主存总线的数据传输带宽。
2. **硬件预取（Prefetching）——隐藏延迟（Latency Hiding）**
   - 所有现代 CPU 都内置硬件预取逻辑，动态分析程序的访存模式，预测即将访问的地址（例如提前预测 `r2` 与 `r3` 的地址并提前发起加载请求）：
     ```asm
     // predict value of r2, initiate load
     // predict value of r3, initiate load
     ...
     ...    // data arrives in cache
     ...    // data arrives in cache
     ld  r0, mem[r2]   // cache hit!
     ld  r1, mem[r3]   // cache hit!
     add r0, r0, r1
     ```
   - 当真正执行到 `ld` 指令时，数据已到达缓存并命中，从而消除停顿。
   - **风险**：如果预取器猜错地址，不仅占用宝贵的访存带宽，还会驱逐有用数据造成**缓存污染（Cache Pollution）**，反而拖慢性能。

---

## 五、核心思想三：硬件多线程与延迟隐藏（Hardware Multi-Threading）

### 5.1 用线程交错隐藏访存停顿

除了缓存与预取，另一种应对长访存延迟的核心思路是**多线程（Multi-Threading）**：**在同一个处理器核心上交错执行多个线程，用其他可运行线程的计算去填补当前线程的停顿周期**。与预取一样，多线程属于**延迟隐藏（Latency Hiding）**技术，而非降低单次访存物理延迟的技术。

以一颗拥有 8 个 SIMD ALU 的单核为例：
- **单线程配置（1 hardware thread）**：仅执行 Thread 1（处理元素 0…7）。每当发起主存加载后，整颗核心及全部 8 个 ALU 陷入长时间停顿，硬件利用率极低。
- **四硬件线程配置（4 hardware threads）**：同一核心维护 4 套执行上下文，分别负责 Thread 1（元素 0…7）、Thread 2（元素 8…15）、Thread 3（元素 16…23）与 Thread 4（元素 24…31）。
  - 当 Thread 1 因访存进入 **Stall（停顿）**状态时，核心立即切换执行 Thread 2；
  - 当 Thread 2 停顿时，切换至 Thread 3，继而切换至 Thread 4；
  - 当 Thread 1 的访存数据返回后，其状态转为 **Runnable（就绪可运行）**，待当前运行线程停顿或切换时继续推进，直至 **Done（完成）**。

### 5.2 面向吞吐计算的本质权衡

上述执行时间线揭示了一个关键现象：当 Thread 1 数据已返回变为 `Runnable` 时，它可能并不会立刻上机执行，因为核心此时正在运行另一个线程。

> **吞吐导向系统的核心思想（Throughput Computing Trade-Off）**：为了显著提升多任务/多线程并发运行时的**整体系统吞吐量（Overall System Throughput）**，允许适度**延长任意单个线程完成其工作的时间（Single-Thread Latency）**。

### 5.3 片上执行上下文存储的容量权衡

核心用来保存多条线程执行上下文（寄存器文件或 L1 缓存）的片上存储空间是**有限资源**，因此存在直接的设计折衷：
- **大量小型上下文（Many Small Contexts，如 16 个硬件线程）**：每个线程分得的寄存器/工作集空间较小，但核心具备**极强的延迟隐藏能力**（有 16 个独立线程可供切换）。
- **少量大型上下文（Four Large Contexts，如 4 个硬件线程）**：每个线程拥有充裕的片上寄存器/工作集存储，减少寄存器溢出，但**延迟隐藏能力较低**。

![课件 Slide 58：单核配置 4 套大型执行上下文的微架构示意图。芯片上固定容量的上下文存储区被划分为 4 块较大的独立区域（编号 1 至 4），为每个硬件线程提供更大的工作集存储空间，但可同时驻留的硬件线程数较少，因此延迟隐藏能力较弱（相较于 16 套小型上下文方案）。](/assets/images/03_basicarch_s58.png)

### 5.4 硬件多线程的分类与利弊总结

在**硬件支持的多线程（Hardware-Supported Multi-Threading）**中，由**处理器核心硬件**（而非操作系统）维护多个线程的执行上下文，并在每个时钟周期决定调度哪个就绪线程的指令送入 ALU。需要注意：**多线程并未增加核心的 ALU 数量**，它只是在面对高延迟操作（如访存）时更高效地利用既有 ALU。

硬件多线程主要分为两类：

1. **交错多线程（Interleaved Multi-Threading，又称时间多线程 Temporal Multi-Threading）**：
   - 即上述模型：每个时钟周期，核心选择一个就绪线程，将其指令发射到 ALU 执行（涵盖按停顿切换的粗粒度模式与逐周期切换的细粒度模式）。
2. **同时多线程（Simultaneous Multi-Threading, SMT）**：
   - 超标量 CPU 设计的自然延伸；
   - **在同一个时钟周期内**，核心可同时从**多个不同线程**中挑选指令，发射到不同的空闲功能单元并行执行；
   - 典型实例：**Intel Hyper-Threading（超线程技术）**，每核支持 2 个硬件线程。

**多线程机制的收益与代价总结**：
- **收益**：更高效地利用单核 ALU 资源——隐藏长访存延迟；在单线程缺乏足够 ILP 时，填满超标量架构的多个功能单元。
- **代价**：
  1. 需要额外的片上存储空间来保存多套线程执行上下文；
  2. 会延长任意单个线程的运行时间（对吞吐优先的并行应用通常不是问题）；
  3. 要求程序暴露出**远多于 ALU 数量**的独立工作量；
  4. **高度依赖内存带宽**：更多并发线程 $\rightarrow$ 更大的聚合工作集 $\rightarrow$ 每线程分摊的缓存空间变小 $\rightarrow$ 可能更频繁地访问主存（虽然能隐藏延迟，却推高了对主存带宽的需求）。

### 5.5 综合算力规模示例：假想芯片与 NVIDIA GTX 480 GPU

将多核、SIMD 与硬件多线程三者结合，先看我们构造的**假想多核芯片**：
- **16 个核心** $\times$ **每核 8 个 SIMD ALU**（共 **128 个 ALU**）$\times$ **每核 4 个硬件线程**；
- 芯片支持 **16 条同时执行的指令流**、**64 条并发驻留的指令流**；
- 为了发挥该芯片的最大延迟隐藏能力，程序至少需要提供 $16 \times 8 \times 4 = \mathbf{512}$ **份相互独立的计算任务**！

**GPU 是将吞吐导向思想推向极致的处理器**。以课件剖析的 **NVIDIA GTX 480（Fermi 架构）**为例（数据来源：*Fermi Compute Architecture Whitepaper* 与 *CUDA Programming Guide 3.1, Appendix G*）：
- **单核（SM）结构**：
  - 2 组各 16 个 SIMD 功能单元（每组 16 个单元共享一套控制逻辑，每周期执行 1 次乘加 MUL-ADD），合计每核 **32 个 ALU**；
  - 片上 **128 KB 执行上下文存储**（寄存器文件）；
  - **64 KB 片上存储**（可配置为 16 KB + 48 KB 的“共享内存”与 L1 缓存）；
  - 硬件指令以 **32 个数据元素**为一组执行，称为一个 **Warp**（可将 1 个 Warp 理解为发射 32 宽向量指令的硬件线程）；
  - 单个核心最多可同时交错调度 **48 个 Warp**，即单核可并发处理 $48 \times 32 = 1,536$（**超过 1,500 个**）数据元素！
- **全芯片规模**：GTX 480 共有 **15 个核心**，全片共计 $15 \times 32 = \mathbf{480}$ **个 ALU**，最多可并发在途处理 $15 \times 1,536 = 23,040$（**约 23,000 个**）数据元素！

### 5.6 CPU 与 GPU 存储层次结构对比

![课件 Slide 65：CPU 与 GPU 存储层次结构对比图。上方 CPU 架构每核配置 32 KB L1 与 256 KB L2 缓存，多核共享 8 MB L3 大缓存，通过 25 GB/s 总线连接 GB 级 DDR3 DRAM，特点是“大缓存、少线程、适中带宽，主要依赖缓存与预取”；下方 GPU（GTX 480）架构每核配置 128 KB 执行上下文、12 KB 纹理缓存与 64 KB 便笺式内存/L1 缓存，共享仅 768 KB L2 缓存，通过 177 GB/s 高带宽总线连接约 1 GB GDDR5 DRAM，特点是“小缓存、海量线程、超高带宽，主要依赖硬件多线程隐藏延迟”。](/assets/images/03_basicarch_s65.png)

| 维度 | 传统多核 CPU | 吞吐导向 GPU（以 GTX 480 为例） |
| :--- | :--- | :--- |
| **核内缓存/便笺内存** | 32 KB L1 + 256 KB L2（私有） | 64 KB Scratchpad/L1 + 12 KB 纹理缓存 |
| **末级共享缓存** | 8 MB L3（大缓存） | 768 KB L2（小缓存） |
| **核内线程上下文** | 少量（1–2 线程/核） | 128 KB 寄存器文件（最多 48 Warps / 1536 线程/核） |
| **片外显存/内存带宽** | 适中（如 25 GB/s DDR3） | 极高（如 177 GB/s GDDR5） |
| **延迟应对核心策略** | 主要依靠**大缓存与硬件预取** | 主要依靠**海量硬件多线程交错** |

---

## 六、内存带宽瓶颈与算术强度（Bandwidth & Arithmetic Intensity）

### 6.1 思想实验：大向量逐元素相乘

考虑一个极简任务：对两个包含**数百万个单精度浮点数**的超大向量 $A$ 和 $B$ 执行逐元素乘法：
1. 从内存加载 `A[i]`（4 字节）；
2. 从内存加载 `B[i]`（4 字节）；
3. 计算 `A[i] * B[i]`（1 次浮点乘法 `MUL`）；
4. 将结果写回内存 `C[i]`（4 字节）。

每次乘法需要 **3 次访存操作（共计 12 字节）**。由于向量规模极大，数据无法驻留在片上缓存中，几乎每次访问都必须穿透到主存：
- **NVIDIA GTX 480 GPU** 在 1.2 GHz 频率下每时钟周期可执行 480 次 `MUL`；
- 若要让全部 480 个运算单元满载运转，所需主存带宽约为 **$6.4\text{ TB/s}$**（按十进制 $480 \times 1.2\times 10^9 \times 12\text{ B} = 6.912\text{ TB/s}$，按二进制 $\text{TiB/s}$ 约为 $6.29\text{ TiB/s}$）；
- 但 GTX 480 实际仅拥有 **177 GB/s** 的片外显存带宽！
- **结果**：GPU 仅能发挥约 **~3% 的峰值计算效率**！但即便只有 ~3% 的计算效率，它仍然比连接在 25 GB/s 内存总线上的 2.6 GHz 四核 Core i7（第 4 代）CPU **快约 7 倍**（因为该 CPU 在同一任务上同样受限于内存总线带宽，算力效率也处于相似的低水平，而 $177 / 25 \approx 7.08\times$）。

### 6.2 带宽受限与算术强度

> **带宽受限（Bandwidth Limited）**：当处理器请求数据的速率超过内存系统的供数上限时，**再多的延迟隐藏（再多的硬件线程）也无济于事**。突破带宽瓶颈是吞吐优化型系统应用程序开发者面临的普遍挑战。

因此，带宽是极其稀缺的关键资源。高性能并行程序必须遵循两条准则：
1. **重构计算组织方式，减少访问主存的频次**：
   - **线程内时间局部性优化（Intra-Thread Temporal Locality）**：尽量复用同一线程此前已加载到寄存器/缓存中的数据；
   - **线程间协作共享（Inter-Thread Cooperation）**：让多个线程共享已加载至片上共享内存或缓存中的数据。
2. **用更少的访存支撑更多的算术运算（“算术几乎是免费的”）**：
   - **算术强度（Arithmetic Intensity）**：指令流中**数学运算次数**与**数据访问操作量（或字节数）**的比值。
   - **核心结论**：程序必须具备足够高的算术强度，才能高效利用现代处理器的庞大算力。

---

## 七、全讲核心总结与必备术语表

### 7.1 三大架构原则与两项系统现实

1. 所有现代处理器都在不同程度上采用三大核心思想：
   - **多核化**：采用更简洁的核心，以线程级并行（TLP）替代极度复杂的指令级并行（ILP）；
   - **SIMD 向量化**：将指令流控制开销均摊到多个 ALU 上，以极小额外硬件成本大幅扩张算力；
   - **硬件多线程**：隐藏长访存延迟、填满超标量空闲槽位，更高效地利用已有计算资源。
2. 由于现代芯片的算术吞吐极高，无论是 CPU 还是 GPU，大量并行应用实际上都处于**带宽受限（Bandwidth-Bound）**状态。
3. GPU 与 CPU 共享完全相同的吞吐计算思想，只是 GPU 将这些概念推向了极致规模。

### 7.2 课程后续必备核心术语

- **多核处理器（Multi-core processor）**
- **SIMD 执行（SIMD execution）**
- **一致性控制流（Coherent control flow）**
- **硬件多线程（Hardware multi-threading）**：包含**交错多线程（Interleaved multi-threading）**与**同时多线程（Simultaneous multi-threading, SMT）**
- **访存延迟（Memory latency）**与**访存带宽（Memory bandwidth）**
- **带宽受限应用（Bandwidth-bound application）**
- **算术强度（Arithmetic intensity）**

---

## 八、综合复盘：从最简标量核到现代多核的演进路径

课件最后（Slide 71–81）以 `sinx` 程序为主线，逐层叠加架构特性，检验对本讲全部概念的融会贯通：

1. **最简标量单核（Slide 72）**：1 套 `Fetch/Decode` + 1 套 `Execution Context` + 1 个 `ALU`，每周期完成 1 条指令，运行原始串行 `sinx`。
2. **单核超标量（Slide 73）**：代码**无需修改**；核心拥有 2 套 `Fetch/Decode` 与 `Exec 1` / `Exec 2` 共享 1 套执行上下文，硬件在运行期自动检测单条指令流中的独立指令，每周期最多执行 2 条指令。
3. **双核执行（Slide 74）**：使用 `pthreads` 修改程序，显式创建 2 条控制流（2 条指令流）；每核每周期各自执行 1 条指令。
4. **双核 + 超标量（Slide 75）**：同样运行 2 线程 `pthreads` 程序，每核每周期最多执行 2 条指令。
5. **四核执行（Slide 76）**：改用 `forall` 表达大量独立迭代；四核处理器每核每周期执行 1 条指令。
6. **四核 × 8 宽 SIMD（Slide 77）**：观察到程序需对大量数据执行完全相同的循环体，共享指令流到 8 个 ALU；每核每周期执行 1 条 8 宽 SIMD 指令。
7. **四核 × 8 宽 SIMD × 硬件多线程（Slide 78）**：观察到内存加载/存储延迟极长，每核维护 2 套执行上下文；当一条指令流遭遇访存停顿时，切换执行另一条指令流中的算术指令以隐藏延迟。
8. **四核 × 超标量 × SIMD × 硬件多线程（Slide 79）**：每核配置 2 套执行上下文、2 套 `Fetch/Decode`、1 个标量执行单元（`Exec 1`）与 1 个 8 宽 SIMD 执行单元（`SIMD Exec 2`），每核每周期最多执行 2 条指令（1 条标量 + 1 条 8 宽 SIMD），遭遇停顿时切换至另一硬件上下文。
9. **全芯片互连整合（Slide 80）**：在 4 个上述超标量 SIMD 多线程核心之下，为每核配备私有 **L1 缓存**与 **L2 缓存**，经由**片上互连（On-chip Interconnect）**连接共享 **L3 缓存**、**内存控制器（Memory Controller）**及通往 DRAM 的**内存总线（Memory Bus）**。整颗芯片共 4 核、每核 2 路多线程（芯片上最多同时活跃 8 个硬件线程）、每核每周期最多发射 2 条指令（含 1 条 8 宽 SIMD 指令）。

### 思考题：操作系统与硬件执行上下文的映射（Slide 81）

假设你编写了一个创建 `pthreads` 的 C 应用程序，运行在一颗 **2 核心、每核 2 套执行上下文（全片共 4 套硬件上下文）、每核每周期最多执行 2 条指令（其中 1 条为 8 宽 SIMD）**的处理器上：

- **问题 1**：“谁”负责将你创建的 `pthreads` 映射到处理器的硬件线程执行上下文上？
  - **答案**：**操作系统（Operating System）**。
- **问题 2**：如果你的 C 程序创建了 **2 个 `pthreads`**，站在操作系统的角度，你应如何把这 2 个线程分配到 4 个可用硬件执行上下文上？
  - **工程分析**：应将这 2 个线程分别调度到 **2 个不同的物理核心**（Core 0 的 Context 0 与 Core 1 的 Context 0），而不是塞进同一个物理核心的 2 套上下文里。这样每个线程都能独占一颗核心的完整取指/译码前端、标量与 8 宽 SIMD 执行单元以及全部私有 L1/L2 缓存容量，避免核内资源竞争。
- **问题 3**：如果你的 C 程序创建了 **5 个 `pthreads`**，操作系统又该如何分配？
  - **工程分析**：软件线程数（5）超过了芯片物理硬件上下文总数（4）。操作系统最多只能同时让 4 个线程驻留在 4 套硬件上下文中并发执行，而必须对至少 2 个线程采用**时间片轮转（Time-Slicing）**与**抢占式上下文切换（Preemptive Context Switching）**——这会带来显著的 OS 调度开销（保存/恢复寄存器状态、微秒级切换延迟）以及私有 L1/L2 缓存抖动（Cache Thrashing）。
