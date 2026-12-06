本讲（对应课程 Lecture 5 & 6，共 83 页官方课件）系统剖析现代 GPU 的体系结构演进与 CUDA 并行编程模型。课程从 GPU 最初面向 3D 实时图形渲染的可编程着色管线出发，引出通用 GPU 计算（GPGPU）与 SIMD/SIMT 执行范式；随后完整阐述 CUDA 的线程层次结构（Grid / Block / Thread）、主机与设备内存模型、同步原语及硬件流式多处理器（SM）上的线程块与 Warp 动态调度机制，并对照展示从 NVIDIA GTX 980 到 A100、H100 及 Tensor Core 的硬件演进；最后通过**矩阵乘法（GEMM）**与**并行归约（Parallel Reduction）**两个核心机器学习系统案例，逐步展开寄存器分块、共享内存协作分块、分支一致性、全局内存合并访问与共享内存 Bank 冲突消除等关键优化技术。

---

## 一、从 3D 图形渲染到通用 GPU 计算（GPGPU）

### 1.1 GPU 的原始设计目标：3D 实时渲染

GPU 最初是为 **3D 图形渲染（3D Rendering）** 这一高度规则的大规模数据并行任务而设计的：

- **输入**：三维场景描述，包括三维表面几何（例如三角形网格 Triangle Mesh）、表面材质属性、光源参数与相机视角等。
- **输出**：该场景渲染生成的二维像素图像。
- **渲染任务的简化定义**：计算三维网格中的每一个三角形对输出图像中每一个像素外观的贡献。

随着现代 3D 图形技术的发展，固定功能渲染管线已无法满足多样化材质与复杂光照效果的需求，由此诞生了**图形着色语言（Graphics Shading Languages）**，允许应用程序通过编程方式扩展图形管线的功能：

- 支持多样化的表面材质（Materials）；
- 支持多样化的光照条件（Lighting Conditions）；
- 程序员编写称为**着色器（Shaders）**的小型内核程序，用于定义管线中特定阶段的计算逻辑；
- 渲染管线将着色器函数自动映射到输入数据流的每一个元素上并行执行。

![图形着色语言与可编程渲染管线：输入顶点缓冲区依次经过顶点生成、可编程顶点处理（Vertex Processing）、图元生成、光栅化（Fragment Generation）、可编程片元处理（Fragment Processing）与像素操作，最终输出至图像缓冲区](/assets/images/05_cuda_programming_s04.png)

下面是一个 OpenGL 着色语言（GLSL）的片元着色器（Fragment Shader）示例，用于定义片元处理阶段的行为（本课程不要求掌握 GLSL 语法细节，重点在于理解其作为**内核函数映射至输入片元流**的编程范式）：

```glsl
uniform sampler2D myTexture;   // 只读全局变量：纹理贴图
uniform float3 lightDir;       // 只读全局变量：光照方向
varying vec3 norm;             // 每片元输入：表面法向量
varying vec2 uv;               // 每片元输入：纹理坐标

void myFragmentShader()        // 片元着色器（映射到输入片元流的核函数）
{
   vec3 kd = texture2D(myTexture, uv);
   kd *= clamp(dot(lightDir, norm), 0.0, 1.0);
   return vec4(kd, 1.0);       // 每片元输出：该像素处的 RGBA 表面颜色
}
```

该片元着色器针对每一个被三角形覆盖的片元（像素）独立执行一次。

### 1.2 早期 GPGPU 探索（2001–2003）

在 2001–2003 年间，体系结构与图形学研究者意识到一个关键事实：现代 GPU 在对大规模数据集合（顶点流、片元流、像素流）执行**相同计算（着色器程序）**方面具有极高的吞吐量——这本质上就是 20 世纪 90 年代特种超级计算机所采用的**数据并行（Data-Parallelism）**模式。

早期科学家利用一种巧妙的“Hack”手段在 GPU 上开展科学计算：

1. 将 OpenGL 的输出图像尺寸设为目标输出数组的维度（例如 $512 \times 512$）；
2. 渲染两个恰好覆盖整个屏幕的三角形，其四个顶点坐标分别为 $v_0=(0,0)$、$v_1=(512,0)$、$v_2=(512,512)$、$v_3=(0,512)$；
3. 由此触发屏幕中每个像素执行一次片元着色器，相当于将片元着色器函数并行映射到整个 $512 \times 512$ 元素集合上。

这一时期催生了 **GPGPU（General Purpose Computation on GPUs，GPU 通用计算）** 领域的早期里程碑工作：

- **耦合映像格子仿真**（Coupled Map Lattice Simulation，[Harris 02]）；
- **可编程图形硬件上的光线追踪**（Ray Tracing on Programmable Graphics Hardware，[Purcell 02]）；
- **稀疏矩阵求解器**（Sparse Matrix Solvers，[Bolz 03]）。

---

## 二、SIMD 执行模型与基础 GPU 体系结构

### 2.1 单指令多数据（SIMD）

与传统的单指令单数据（SISD）处理器每次取一条指令并在单个 ALU 上处理单个数据不同，现代单指令多数据（SIMD）处理器将**同一条指令广播并并行执行在所有 ALU 上**。通过增加同一控制单元下挂载的 ALU 数量，可以在极低的控制面积开销下显著提升算力吞吐量。

### 2.2 基础 GPU 体系结构概览

现代 GPU 芯片（涵盖从传统架构到 NVIDIA H100 及其内部 SM 微架构）的核心硬件特征包括：

- **多核芯片（Multi-core Chip）**：片上集成大量流式多处理器核心（Streaming Multiprocessors，简称 SM）；
- **单核内 SIMD 执行**：每个核心内部拥有大量算术逻辑单元，对同一条指令并行执行多路数据运算；
- **单核内硬件多线程执行**：单个核心同时维护并并发调度多个硬件线程上下文，用于隐藏访存与执行延迟；
- **高带宽显存（HBM，High Bandwidth Memory）**：提供高达约 $1\text{ TB/s}$ 量级（最新 H100 更高）的片外访存带宽，通过 PCIe/NVLink 等总线与主机 CPU 系统互联协同工作。

本讲后续内容按以下四部分展开：
1. CUDA 编程抽象（CUDA Programming Abstractions）；
2. GPU 硬件架构与 CUDA 实现（GPU Architectures）；
3. 案例研究一：CUDA 矩阵乘法（Matrix Multiplication in CUDA）；
4. 案例研究二：CUDA 并行归约（Parallel Reduction in CUDA）。

---

## 三、CUDA 编程抽象

### 3.1 CUDA 语言定位与设计目标

CUDA 于 2007 年随 NVIDIA Tesla 架构推出，是一种面向 GPU 编程的“类 C（C-like）”并行编程语言。其核心设计目标是**保持低抽象距离（Low Abstraction Distance）**——即语言提供的编程抽象与现代 GPU 硬件的实际计算能力及性能特征紧密对应。

### 3.2 线程层次结构：Grid、Block 与 Thread

CUDA 程序由层次化的线程组织构成，线程与线程块的索引最高支持三维（以下展示二维示例）：

```cuda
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

在硬件执行层面，**CUDA 线程块（Thread Block）直接映射到 GPU 核心（Streaming Multiprocessor，SM）上执行**。CUDA 为核函数内置了四个核心三维坐标变量：

| 内置变量 | 含义 | 说明 |
| :--- | :--- | :--- |
| `gridDim` | 网格（Grid）的维度 | 表示本次核函数启动包含多少个线程块（沿 $x, y, z$ 维） |
| `blockIdx` | 当前线程块在网格内的索引 | 范围 $[0, \text{gridDim}-1]$ |
| `blockDim` | 线程块（Block）的维度 | 表示每个线程块包含多少个线程（沿 $x, y, z$ 维） |
| `threadIdx` | 当前线程在线程块内的索引 | 范围 $[0, \text{blockDim}-1]$ |

从概念对称性来看，每次启动仅对应单个网格、单个线程本身不可再分，因此隐含恒有 `gridIdx = (1, 1, 1)` 与 `threadDim = (1, 1, 1)`。

### 3.3 基础 CUDA 语法与主机/设备代码分离

下面是一个完整的二维矩阵加法示例，展示了主机端（Host，CPU 串行代码）与设备端（Device，GPU 并行核函数）的协同方式：

```cuda
// ==================== Host 代码（在 CPU 上作为常规 C/C++ 程序串行执行） ====================
const int Nx = 12;
const int Ny = 6;
dim3 threadsPerBlock(4, 3, 1);
dim3 numBlocks(Nx/threadsPerBlock.x,
               Ny/threadsPerBlock.y, 1);
// assume A, B, C are allocated Nx x Ny float arrays
// this call will trigger execution of 72 CUDA threads:
// 6 thread blocks of 12 threads each 
matrixAdd<<<numBlocks, threadsPerBlock>>>(A, B, C);

// ==================== Device 核函数定义（在 GPU 多核上并行执行） ====================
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

关键语法语义说明：

- `<<<numBlocks, threadsPerBlock>>>`：批量启动（Bulk Launch）大量 CUDA 线程，即“启动一个由线程块构成的网格（Grid）”；在同步模型视角下，所有线程终止后算子逻辑完成。
- `__global__`：限定符，声明该函数是一个在 GPU 上执行、由主机端启动的 CUDA 核函数（Kernel）。
- 每个线程依据自身在块内的位置（`threadIdx`）以及所在块在网格中的位置（`blockIdx`）计算其全局网格线程编号 $(i, j)$。

CUDA 要求程序员在编译期**静态、明确地划分主机代码与设备代码**。除了 `__global__` 核函数外，还可以用 `__device__` 定义仅供设备端代码调用的辅助函数：

```cuda
const int Nx = 12;
const int Ny = 6;
dim3 threadsPerBlock(4, 3, 1);
dim3 numBlocks(Nx/threadsPerBlock.x,
               Ny/threadsPerBlock.y, 1);
// assume A, B, C are allocated Nx x Ny float arrays
// this call will cause execution of 72 threads
// 6 blocks of 12 threads each
matrixAddDoubleB<<<numBlocks, threadsPerBlock>>>(A, B, C);

__device__ float doubleValue(float x)
{
   return 2 * x;
}

// kernel definition
__global__ void matrixAddDoubleB(float A[Ny][Nx],
                                 float B[Ny][Nx],
                                 float C[Ny][Nx])
{
   int i = blockIdx.x * blockDim.x + threadIdx.x;
   int j = blockIdx.y * blockDim.y + threadIdx.y;
   C[j][i] = A[j][i] + doubleValue(B[j][i]);
}
```

### 3.4 显式指定 SIMD 线程数与越界保护

在 CUDA 中，启动的核函数线程实例数量由程序**显式指定**，而非由输入数据集合的大小自动决定。当数组尺寸（例如 `Nx = 11`, `Ny = 5`）不是线程块尺寸（`4 × 3`）的整数倍时，需要向上取整配置网格维度，并在核函数内部显式添加边界检查，防止越界访问数组。

![CUDA 显式线程配置与越界保护：Grid 包含 3×2 共 6 个线程块，展开的 Block(1,1) 包含 4×3 共 12 个线程；当矩阵维度为 11×5 时需通过 if (i < Nx && j < Ny) 保护越界访问](/assets/images/05_cuda_programming_s24.png)

对应代码如下：

```cuda
const int Nx = 11; // not a multiple of threadsPerBlk.x
const int Ny = 5;  // not a multiple of threadsPerBlk.y
dim3 threadsPerBlk(4, 3, 1);
dim3 numBlocks(3, 2, 1);
// assume A, B, C are allocated Nx x Ny float arrays
// this call will trigger execution of 72 CUDA threads:
// 6 thread blocks of 12 threads each 
matrixAdd<<<numBlocks, threadsPerBlk>>>(A, B, C);

// kernel definition
__global__ void matrixAdd(float A[Ny][Nx],
                          float B[Ny][Nx],
                          float C[Ny][Nx])
{
   int i = blockIdx.x * blockDim.x + threadIdx.x;
   int j = blockIdx.y * blockDim.y + threadIdx.y;
   // guard against out of bounds array access
   if (i < Nx && j < Ny)
      C[j][i] = A[j][i] + B[j][i];
}
```

### 3.5 条件执行与分支发散（Branch Divergence）

当 SIMD/SIMT 执行组内的不同线程遇到数据相关的条件分支时，GPU 如何处理？考虑以下核函数：

```cuda
// kernel definition
__global__ void f(float A[N])
{
   int i = blockIdx.x * blockDim.x + threadIdx.x;
   float x = A[i];
   if (x > 0) {
      x = 2.0f * x;
   } else {
      x = exp(x, 5.0f);
   }
   A[i] = x;
}
```

硬件执行过程分为三个阶段：

1. **条件分支拆分**：若同一 SIMD 组内部分线程满足 `x > 0` 而另一部分不满足，硬件无法在单周期内让不同 ALU 执行不同指令；
2. **掩码屏蔽（Mask / Discard ALU Output）**：硬件先后串行执行 `if` 分支（`x = 2.0f * x;`）与 `else` 分支（`x = exp(x, 5.0f);`）。在执行 `if` 分支时，不满足条件的通道（Lane）输出被掩码屏蔽丢弃；执行 `else` 分支时反之；
3. **分支汇合（Reconvergence）**：越过 `if-else` 结构后，所有线程重新汇合，继续以满性能（Full Performance）并行执行后续语句 `A[i] = x;`。

由此引出 GPU 编程中的两个核心术语：

- **一致性执行（Coherent Execution）**：同一指令序列作用于所有数据元素，是高效利用 GPU 算力的必要条件。
- **发散执行（Divergent Execution）**：缺乏一致性执行（同组线程走向不同控制流路径），在编写 CUDA 程序时应尽量最小化。

---

## 四、CUDA 内存模型、一维卷积与同步原语

### 4.1 独立的主机与设备地址空间

在标准 CUDA 内存模型中，主机（CPU）与设备（CUDA GPU）拥有**相互独立的内存地址空间**：

- 设备端核函数不能直接访问主机内存；
- 主机端代码也不能直接解引用设备内存指针。

因此，必须通过 `cudaMalloc` 在设备端分配显存，并通过 `cudaMemcpy` 在主机与设备之间显式搬运数据：

```cuda
float* A = new float[N];       
// populate host address space pointer A
for (int i = 0; i < N; i++)
   A[i] = (float)i;
int bytes = sizeof(float) * N;
float* deviceA;                 // allocate buffer in 
cudaMalloc(&deviceA, bytes);    // device address space
// populate deviceA
cudaMemcpy(deviceA, A, bytes, cudaMemcpyHostToDevice);
// note: deviceA[i] is an invalid operation here (cannot 
// manipulate contents of deviceA directly from host.
// Only from device code.)
```

*注：现代 CUDA 亦提供**统一虚拟内存（Unified Virtual Memory, UVM）**机制作为补充，允许主机与设备共享统一虚拟地址视图，由驱动与硬件按需迁移页面。*

### 4.2 设备端三类存储层次

对运行在 GPU 上的 CUDA 核函数而言，可见三种不同作用域与性能特征的内存空间：

1. **每线程私有内存（Per-thread Private Memory）**：仅对单个线程可读可写（存放线程局部变量，优先分配于寄存器，溢出时落入本地内存）。
2. **每线程块共享内存（Per-block Shared Memory）**：对同一线程块内的所有线程可读可写。**引入共享内存的核心目的是实现同一线程块内线程之间的数据共享与协作**，大幅减少对高延迟全局显存的重复访问。
3. **设备全局内存（Device Global Memory）**：对所有线程块中的所有线程可读可写，容量大但访存延迟高、带宽相对片上存储受限。

### 4.3 CUDA 编程实例：一维卷积（1D Convolution）

考虑如下三点均值一维卷积计算：

$$\text{output}[i] = \frac{\text{input}[i] + \text{input}[i+1] + \text{input}[i+2]}{3.0}$$

#### 版本 1：直接访问全局内存

每个线程独立计算一个输出元素，直接从全局内存中读取 3 个相邻的输入元素：

![一维卷积（版本 1）：每个线程直接从全局内存读取 3 个连续输入元素并写入对应输出元素，线程块覆盖 input[0..129] 至 output[0..127]](/assets/images/05_cuda_programming_s36.png)

```cuda
int N = 1024 * 1024;
cudaMalloc(&devInput, sizeof(float) * (N+2));   // allocate array in device memory
cudaMalloc(&devOutput, sizeof(float) * N);      // allocate array in device memory
// properly initialize contents of devInput here ...
convolve<<<N/THREADS_PER_BLK, THREADS_PER_BLK>>>(N, devInput, devOutput);

#define THREADS_PER_BLK 128
__global__ void convolve(int N, float* input, float* output) {
   int index = blockIdx.x * blockDim.x + threadIdx.x;  // thread local variable
   float result = 0.0f;  // thread-local variable
   for (int i=0; i<3; i++)   
     result += input[index + i];
   output[index] = result / 3.f;
}
```

#### 版本 2：复用共享内存（Shared Memory）

相邻线程所需的输入窗口高度重叠：一个包含 128 个线程的线程块总共仅依赖 $128 + 2 = 130$ 个输入元素，但在版本 1 中却触发了 $3 \times 128 = 384$ 次全局内存读取。通过引入 `__shared__` 数组 `support[THREADS_PER_BLK + 2]`，全块线程协作将整个支撑区域（Support Region）一次性加载至片上共享内存，随后在共享内存中完成滑动累加：

```cuda
int N = 1024 * 1024;
cudaMalloc(&devInput, sizeof(float) * (N+2));   // allocate array in device memory
cudaMalloc(&devOutput, sizeof(float) * N);      // allocate array in device memory
// properly initialize contents of devInput here ...
convolve<<<N/THREADS_PER_BLK, THREADS_PER_BLK>>>(N, devInput, devOutput);

#define THREADS_PER_BLK 128
__global__ void convolve(int N, float* input, float* output) {
   int index = blockIdx.x * blockDim.x + threadIdx.x;  // thread local variable
   __shared__ float support[THREADS_PER_BLK+2];        // per-block allocation
   support[threadIdx.x] = input[index];
   if (threadIdx.x < 2) {
      support[THREADS_PER_BLK + threadIdx.x] = input[index+THREADS_PER_BLK]; 
   }
   __syncthreads();      // barrier (all threads in block)
   float result = 0.0f;  // thread-local variable
   for (int i=0; i<3; i++)   
     result += support[threadIdx.x + i];
   output[index] = result / 3.f;
}
```

优化效果：每个线程块对全局内存的加载次数从 $3 \times 128 = 384$ 次骤降至 **130 次**。`__syncthreads()` 保证在任意线程读取 `support[threadIdx.x + i]` 之前，块内所有线程（含前两个负责加载尾部边界元素的线程）均已完成向共享内存的写入。

### 4.4 CUDA 同步原语

CUDA 提供三个层次的同步机制：

1. **块内屏障 `__syncthreads()`**：等待同一线程块内的所有线程全部到达该同步点后再继续执行。
2. **原子操作（Atomic Operations）**：例如 `float atomicAdd(float* addr, float amount)`，同时支持作用于全局内存与共享内存。
3. **主机/设备同步（Host/Device Synchronization）**：核函数执行返回时，在所有线程之间构成一次**隐式全局屏障（Implicit Barrier）**。

---

## 五、CUDA 编译、SM 动态调度与现代 GPU 硬件演进

### 5.1 编译产物与跨型号 GPU 可移植性

CUDA 编译系统的核心目标是让同一份 CUDA 程序能够无缝运行在不同规模的 GPU 上（例如拥有 16 核的高端 GPU 与拥有 6 核的中端 GPU）。以上述一维卷积核函数为例，编译生成的 CUDA 设备二进制文件包含两部分信息：

1. **程序指令文本（Program Text）**；
2. **资源需求元数据（Resource Requirements）**：
   - 每线程块线程数：128 个线程；
   - 每线程私有本地数据：8 字节（即每块 $128 \times 8 = 1024$ 字节）；
   - 每线程块共享内存：130 个 `float`（$130 \times 4 = 520$ 字节）；
   - 启动规模：$N / 128 = 8\text{K}$ 个线程块。

### 5.2 CUDA 线程块动态调度原则

CUDA 架构最核心的设计前提之一是：**线程块之间相互独立，可以按任意顺序执行（线程块之间不存在依赖关系）**。基于这一前提，GPU 硬件工作调度器（GPU Work Scheduler）采用**动态调度策略**，在满足各 SM 资源上限的约束下，实时将网格中的线程块分派到空闲的 SM 核心上执行。

### 5.3 流式多处理器（SM）与 Warp 执行机制

以经典的 NVIDIA GTX 980（Maxwell 架构，2014）的单个 SM 核心为例，其典型硬件资源上限为：

- **最大驻留 Warp 上下文数**：64 个 Warp（最多 $64 \times 32 = 2048$ 个并发 CUDA 线程）；
- **共享内存容量**：96 KB；
- **执行单元**：32 路宽度的 SIMD 功能单元（共享控制逻辑，每周期可执行 1 次乘加 MUL-ADD 运算）。

**什么是 Warp？**
- Warp 是 NVIDIA GPU 上 CUDA 实现的底层硬件调度单位：同一线程块中每 **32 个 CUDA 线程**组成一个 Warp，共享同一条指令流，采用 32 路 SIMD 硬件同步执行。
- 对于 128 线程的 `convolve` 线程块，它被划分为 $128 / 32 = 4$ 个 Warp。
- **SM 每时钟周期的调度行为**：
  - 从 SM 上驻留的最多 64 个 Warp 中挑选最多 **4 个可运行的 Warp** 发射执行（**线程级并行 TLP**）；
  - 为每个被选中的 Warp 选择最多 **2 条可运行的指令**双发射（**指令级并行 ILP**）。

### 5.4 实例追踪：在双 SM GPU 上运行 `convolve` 核函数

假设主机端启动 1000 个 `convolve` 线程块（每块需要 128 线程、$130 \times 4 = 520$ 字节共享内存*[注：原讲义第 45–53 页项目符号中将 $130\times 4$ 笔误写为 512 字节，第 44、46、49 页仍按精确值 520 字节计算]*），运行在一颗假设的、每核仅有 $1.5\text{ KB}$ 共享内存的双 SM GPU 上，动态调度流程如下：

1. **Step 1**：主机端将核函数描述符发送至 GPU 工作调度器（`EXECUTE: convolve`, `ARGS: N, input_array, output_array`, `NUM_BLOCKS: 1000`）。
2. **Step 2**：调度器将 Block 0 映射至 Core 0，为其预留 128 个线程的执行上下文与 520 字节共享内存。
3. **Step 3**：调度器持续将 Block 1、Block 2、Block 3 映射到两个核心的可用上下文与共享内存空间；当每个核心均驻留 2 个线程块时，虽然线程槽位可能尚有余量，但第 3 个线程块因共享内存不足而无法装入（$3 \times 520\text{ B} = 1560\text{ B} > 1.5\text{ KB}$），调度暂停等待。
4. **Step 4**：Core 0 上的 Block 0 执行完毕，释放其占用的上下文与 520 字节共享内存。
5. **Step 5**：调度器立即将 Block 4 分派到 Core 0，映射至刚刚释放的执行上下文 `0–127`。
6. **Step 6**：Core 0 上的 Block 2 执行完毕并释放资源。
7. **Step 7**：调度器将 Block 5 分派到 Core 0，映射至执行上下文 `128–255`。如此往复，直至全部 1000 个线程块执行完成。

### 5.5 GPU 硬件演进：从 GTX 980（2014）到 H100（2022）与 Tensor Core

以 NVIDIA GTX 980 为基准：全片拥有 16 个 SMM 核心，主频约 $1.1\text{ GHz}$（基础频率 $1064\text{ MHz}$），算力与并发规模如下：

- **SIMD 乘加 ALU 总数**：$16\text{ SM} \times 4\text{ Warp调度片/SM} \times 32\text{ 线程/Warp} = 2048$ 个 SIMD 乘加单元；
- **峰值单精度算力**：约 $4.6\text{ TFLOPs}$；
- **全片最大驻留并发量**：$16 \times 64 = 1024$ 个交错执行 Warp，即全片同时驻留 **32,768 个 CUDA 线程**。

历经近十年的演进，GPU 单个 SM 的基本编程执行抽象保持高度稳定，但核心数量、片上存储与专用矩阵单元实现了跨越式增长：

| 硬件指标 | NVIDIA GTX 980 (2014) | NVIDIA A100 (2020) | NVIDIA H100 (2022) |
| :--- | :--- | :--- | :--- |
| 基准时钟频率（Clock Speed） | $1064\text{ MHz}$ | — | $1110\text{ MHz}$ |
| 每 SM 最大驻留 Warp 数 | 64 | 64 | 64 |
| 每 Warp 线程数 | 32 | 32 | 32 |
| 每 SM 共享内存容量 | $96\text{ KB}$ | $168\text{ KB}$ | $256\text{ KB}$ |
| SM 核心总数 | 16 SMs | — | 132 SMs |
| 峰值计算吞吐量 | $4.6\text{ TFLOPs}$ | — | $\sim 1000\text{ TFLOPs}$（主要得益于 Tensor Core） |

从 Volta/Ampere 到 Hopper（H100）架构，峰值算力从 $4.6\text{ TFLOPs}$ 跃升至近 $1000\text{ TFLOPs}$ 的最核心驱动力是 SM 内部集成的专用矩阵乘加硬件单元——**Tensor Core**，它能够在单条硬件指令周期内直接完成小矩阵块的高吞吐乘累加运算，极大契合现代深度学习工作负载。

---

## 六、案例研究一：CUDA 矩阵乘法（GEMM）的多级分块优化

任务目标：计算两个 $N \times N$ 矩阵的乘积 $C = A \times B$。

### 6.1 朴素实现（Strawman Implementation）

最直接的映射方式是让每个 CUDA 线程负责计算输出矩阵 $C$ 中的**单个元素** $C[x][y]$：

![朴素矩阵乘法实现（Strawman Matmul）：每个线程遍历矩阵 A 的一整行与矩阵 B 的一整列以计算 C 中的单个元素，总计产生 2N³ 次全局内存访问](/assets/images/05_cuda_programming_s62.png)

```cuda
// Host 启动配置
int N = 1024;
dim3 threadsPerBlock(32, 32, 1);
dim3 numBlocks(N/32, N/32, 1);
matmul<<<numBlocks, threadsPerBlock>>>(A, B, C);

// Device 核函数
__global__ void mm(float A[N][N], float B[N][N], float C[N][N]) {
  int x = blockIdx.x * blockDim.x + threadIdx.x;
  int y = blockIdx.y * blockDim.y + threadIdx.y;
  result = 0; 
  for (int k = 0; k < N; ++k) {
    result += A[x][k] * B[k][y];
  }
  C[x][y] = result;
}
```

**全局内存访问量分析**：
- 每个线程的全局内存访问次数：$2N$；
- 线程总数：$N^2$；
- **总全局内存访问次数**：$2N^3$。每次乘加（2 FLOPs）需要 2 次全局内存读取，几乎毫无数据复用。

### 6.2 优化一：线程级寄存器分块（Thread-Level Register Tiling）

让每个线程不再只计算 1 个元素，而是负责计算输出矩阵 $C$ 中的一个 **$V \times V$ 子矩阵**。在内层迭代步 $k$ 中，线程只需加载 $A$ 的长度为 $V$ 的列向量 `a[V]` 与 $B$ 的长度为 $V$ 的行向量 `b[V]` 到私有寄存器中，即可执行 $V^2$ 次乘加外积更新 `c[V][V]`：

```cuda
__global__ void mm(float A[N][N], float B[N][N], float C[N][N]) {
  int ybase = blockIdx.y * blockDim.y + threadIdx.y;
  int xbase = blockIdx.x * blockDim.x + threadIdx.x;
 
  float c[V][V] = {0};
  float a[V], b[V];
  for (int k = 0; k < N; ++k) {
    a[:] = A[xbase*V : xbase*V + V, k]; 
    b[:] = B[k, ybase*V : ybase*V + V];  
    for (int y = 0; y < V; ++y) {
      for (int x = 0; x < V; ++x) {
        c[x][y] += a[x] * b[y];
      }
    }
  }
  C[xbase * V : xbase*V + V, ybase*V : ybase*V + V] = c[:];
}
```

**全局内存访问量分析**：
- 每步 $k$ 完成 $2V$ 次加载对应 $V^2$ 次乘加运算；
- 每个线程的全局内存访问次数：$2NV$；
- 线程总数：$N^2 / V^2$；
- **总全局内存访问次数**：$\frac{N^2}{V^2} \times 2NV = \frac{2N^3}{V}$（较朴素版本降低 $V$ 倍）。

### 6.3 优化二：线程块级共享内存分块（Block-Level Shared Memory Tiling）

进一步引入片上共享内存构建两级分块层次：
- 每个**线程块**负责计算输出矩阵 $C$ 的一个 $L \times L$ 子矩阵块；
- 沿归约维度 $K$ 按步长 $S$ 切分，将 $A$ 和 $B$ 的 $S \times L$ 分片协作加载至共享内存 `sA[S][L]` 与 `sB[S][L]`；
- 块内每个**线程**在共享内存上继续复用寄存器分块，计算其负责的 $V \times V$ 子块。

原讲义伪代码如下*[注：原讲义伪代码中第 10、11 行索引误将外层循环变量 `ko` 写作 `k`，第 15 行 `b[:]` 误写作 `sA`，实际应读取 `sB`]*：

```cuda
__global__ void mm(float A[N][N], float B[N][N], float C[N][N]) { 
  __shared__ float sA[S][L], sB[S][L]; 
  float c[V][V] = {0};
  float a[V], b[V];
  int yblock = blockIdx.y;
  int xblock = blockIdx.x;
 
  for (int ko = 0; ko < N; ko += S) {
    __syncthreads(); 
    // needs to be implemented by thread cooperative fetching
    sA[:, :] = A[k : k + S, yblock * L : yblock * L + L]; 
    sB[:, :] = B[k : k + S, xblock * L : xblock * L + L]; 
    __syncthreads();
    for (int ki = 0; ki < S; ++ki) {
      a[:] = sA[ki, threadIdx.y * V : threadIdx.y * V + V];
      b[:] = sA[ki, threadIdx.x * V : threadIdx.x * V + V]; // 注：实际应为 sB
      for (int y = 0; y < V; ++y) {
        for (int x = 0; x < V; ++x) {
          c[y][x] += a[y] * b[x];
        }
      }
    } 
  }
  int ybase = blockIdx.y * blockDim.y + threadIdx.y;
  int xbase = blockIdx.x * blockDim.x + threadIdx.x;
  C[ybase * V : ybase*V + V, xbase*V : xbase*V + V] = c[:];
}
```

**两级内存复用定量分析**：

| 存储层次 | 单位访存量 | 并发实体数 | 总访存次数 | 控制旋钮 |
| :--- | :--- | :--- | :--- | :--- |
| **全局内存（Global Memory）** | 每线程块 $2NL$ | 线程块数 $N^2 / L^2$ | $\mathbf{2N^3 / L}$ | $L$（块级复用旋钮） |
| **共享内存（Shared Memory）** | 每线程 $2VN$ | 线程数 $N^2 / V^2$ | $\mathbf{2N^3 / V}$ | $V$（线程级复用旋钮） |

可见，**$L$ 与 $V$ 分别是控制全局内存复用与共享内存复用的两个核心旋钮（Reuse Knobs）**。

### 6.4 线程协作取数（Cooperative Fetching）

上述伪代码中的分片加载 `sA[:, :] = A[k : k + S, yblock * L : yblock * L + L]` 需要由线程块内所有线程共同协作完成——每个线程仅负责搬运该分片中的一小部分元素，从而实现块级复用：

```cuda
int nthreads = blockDim.y * blockDim.x;
int tid = threadIdx.y * blockDim.x + threadIdx.x;
for (int j = 0; j < L * S / nthreads; ++j) {
  int y = (j * nthreads + tid) / L;
  int x = (j * nthreads + tid) % L;
  s[y, x] = A[k + y, yblock * L + x]; 
}
```

---

## 七、案例研究二：CUDA 并行归约（Parallel Reduction）

### 7.1 问题定义与多块归约挑战

**并行归约（Parallel Reduction）** 是机器学习系统算子（如 LayerNorm/BatchNorm 归一化、Softmax 等）中最基础且关键的并行原语之一：给定长度为 $n$ 的大数组 $A$，计算其总和

$$\sum_{i=1}^{n} A[i]$$

在单个线程块内部，通常采用**树形归约（Tree-based Reduction）**将输入逐层折叠（例如输入 `[3, 1, 7, 0, 4, 1, 6, 3]` 经三层树形求和依次得到 `[4, 7, 5, 9]` $\to$ `[11, 14]` $\to$ `[25]`）。

然而，为了充分利用 GPU 的全部 SM 核心，必须启动多个线程块，使每个线程块分别归约数组的一个切片。由此产生核心挑战：**如何在不同线程块之间汇总各自的部分和？**

### 7.2 为何 CUDA 不提供全局线程块间同步？解决方案：核函数分解

回顾 CUDA 的基本假设：线程块可以按任意顺序调度执行，彼此之间不能直接同步。其硬件根源在于：

1. 在包含大量 SM 的 GPU 上构建硬件全局屏障代价极为高昂；
2. 当启动的线程块总数大于 `SM 数量 × 每 SM 最大驻留块数` 时，如果已驻留的线程块在全局屏障处等待尚未被调度上核的线程块，将直接导致**系统死锁（Deadlock）**。

**标准解决方案：核函数分解（Kernel Decomposition）**
- 将多层树形归约拆分为**多次连续的核函数调用**，利用每次核函数结束时的隐式全局同步替代显式跨块屏障；
- 现代 GPU 上启动一次核函数的软硬件开销极低；
- 各归约层级执行的是完全相同的核函数代码，上一层所有线程块写入全局内存的部分和数组即作为下一层的输入数组，直至归约为单个标量结果。

### 7.3 版本 1：交错寻址（Interleaved Addressing）与分支发散缺陷

```cuda
__global__ void reduce0(int *g_idata, int *g_odata) {
  extern __shared__ int sdata[];
  // each thread loads one element from global to shared mem
  unsigned int tid = threadIdx.x;
  unsigned int i = blockIdx.x * blockDim.x + threadIdx.x;
  sdata[tid] = g_idata[i];
  __syncthreads();

  // do reduction in shared mem
  for (unsigned int s = 1; s < blockDim.x; s *= 2) {
    if (tid % (2 * s) == 0) {
      sdata[tid] += sdata[tid + s];
    }
    __syncthreads();
  }
  
  // write result for this block to global mem 
  if (tid == 0) g_odata[blockIdx.x] = sdata[0];
}
```

关键问题剖析：
- **为何需要两次 `__syncthreads()`？** 第一次确保所有线程都已将全局内存数据加载进 `sdata[]`，之后才能开始归约读取邻居元素；循环内的第二次确保本轮所有活跃线程均完成对 `sdata[tid]` 的更新，再进入下一轮步长 $2s$ 的读取。
- **为何该实现很慢？** 核心瓶颈在于**高度发散的 Warp（Highly Divergent Warps）**（且取模运算 `%` 本身指令代价很高）。观察前 16 个线程在 $s=1, 2, 4$ 轮次中条件 `tid % (2*s) == 0` 的真值分布：

| 线程号 `tid` | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 |
| :--- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| **$s=1$** | **T** | F | **T** | F | **T** | F | **T** | F | **T** | F | **T** | F | **T** | F | **T** | F |
| **$s=2$** | **T** | F | F | F | **T** | F | F | F | **T** | F | F | F | **T** | F | F | F |
| **$s=4$** | **T** | F | F | F | F | F | F | F | **T** | F | F | F | F | F | F | F |

活跃线程稀疏地散布在每一个 Warp 中，导致绝大多数 Warp 内部同时存在 `T` 和 `F` 线程，硬件被迫执行屏蔽掩码，SIMD 通道利用率极低。

### 7.4 版本 2：跨步索引与无发散 Warp（Strided Index & Non-Divergent Warp）

为了消除分支发散，将条件判断改为让编号靠前的连续线程承担有效归约槽位，编号靠后的线程全部判定为假（`F`）：

```cuda
// 原版本（发散）
for (unsigned int s = 1; s < blockDim.x; s *= 2) {
  if (tid % (2 * s) == 0) {
    sdata[tid] += sdata[tid + s];
  }
  __syncthreads();
}

// 优化版本（跨步索引，无 Warp 内发散）
for (unsigned int s = 1; s < blockDim.x; s *= 2) {
  int index = 2 * s * threadIdx.x;
  if (index < blockDim.x) {
    sdata[index] += sdata[index + s];
  }
  __syncthreads();
}
```

此时前 16 个线程的真值分布变为连续前缀：

| 线程号 `tid` | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 |
| :--- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| **$s=1$** | **T** | **T** | **T** | **T** | **T** | **T** | **T** | **T** | F | F | F | F | F | F | F | F |
| **$s=2$** | **T** | **T** | **T** | **T** | F | F | F | F | F | F | F | F | F | F | F | F |
| **$s=4$** | **T** | **T** | F | F | F | F | F | F | F | F | F | F | F | F | F | F |

在大线程块中，前一半 Warp 全部为 `T` 满载执行，后一半 Warp 全部为 `F` 可直接跳过，充分利用了硬件 Warp 调度机制。

### 7.5 合并内存访问（Coalesced Memory Access）与共享内存 Bank 冲突

然而，版本 2 依然存在隐藏的片上访存性能瓶颈。为此需理解 GPU 内存系统的两大核心硬件机制：

#### 1. 合并内存访问（Coalesced Memory Access）
当同一 Warp 中的多个 GPU 线程（例如 `t1, t2, t3, t4`）在一次访存指令中访问**连续的内存地址**（如第 1 次加载访问地址 `1, 2, 3, 4`，第 2 次访问 `5, 6, 7, 8`，第 3 次访问 `9, 10, 11, 12`）时，硬件可将它们合并为最少数量的高效内存事务，从而最大化显存带宽利用率；反之，若各线程以大跨步访问非连续地址（Non-coalesced Access），则会导致严重的带宽浪费。

#### 2. 共享内存 Bank 冲突（Shared Memory Bank Conflicts）
片上共享内存被划分为多个独立编址的存储体（Bank）。**同一 Warp 的所有访存请求仅当命中不同 Bank 时才能在单个时钟周期内全部完成**；若同一 Warp 中有两个及以上通道访问**同一 Bank 中的不同字（Word）**，就会触发 **Bank 冲突（Bank Conflict）**，硬件不得不将冲突访问串行化执行。

以 8 个 Bank（`B0`–`B7`）、8 个通道（`t0`–`t7`）为例对照说明：

- **存在冲突（2-Way Conflict，跨步为 2）**：通道 `t0`–`t7` 依次访问字 `0, 2, 4, 6, 8, 10, 12, 14`：

| Bank 编号 | B0 | B1 | B2 | B3 | B4 | B5 | B6 | B7 |
| :--- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| 命中的线程通道 | `t0`, `t4` | — | `t1`, `t5` | — | `t2`, `t6` | — | `t3`, `t7` | — |

4 个偶数 Bank 每个都要服务 2 个线程通道，而 4 个奇数 Bank 完全空闲，访问耗时翻倍至 **2 个周期**，有效带宽减半。

- **无冲突（Conflict-Free，连续访问）**：通道 `t0`–`t7` 依次访问字 `0, 1, 2, 3, 4, 5, 6, 7`：

| Bank 编号 | B0 | B1 | B2 | B3 | B4 | B5 | B6 | B7 |
| :--- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| 命中的线程通道 | `t0` | `t1` | `t2` | `t3` | `t4` | `t5` | `t6` | `t7` |

每个 Bank 恰好服务 1 个通道，仅需 **1 个周期**即可完成，实现满带宽。

### 7.6 顺序寻址（Sequential Addressing）：彻底消除 Bank 冲突

前述交错/跨步索引版本由于 `index = 2 * s * threadIdx.x` 带有偶数倍步长 $2s$，会导致严重的共享内存 Bank 冲突。**顺序寻址（Sequential Addressing）** 将循环方向反转，使步长 $s$ 从 `blockDim.x / 2` 逐轮折半至 $1$，并直接用连续的 `threadIdx.x` 索引共享内存：

```cuda
// 优化前：跨步索引（存在共享内存 Bank 冲突）
for (unsigned int s = 1; s < blockDim.x; s *= 2) {
  int index = 2 * s * threadIdx.x;
  if (index < blockDim.x) {
    sdata[index] += sdata[index + s];
  }
  __syncthreads();
}

// 优化后：反转循环 + 基于 threadIdx.x 的顺序寻址（完全合并且无 Bank 冲突）
for (unsigned int s = blockDim.x / 2; s > 0; s /= 2) {
  if (threadIdx.x < s) {
    sdata[threadIdx.x] += sdata[threadIdx.x + s];
  }
  __syncthreads();
}
```

在顺序寻址版本中，任意一轮的活跃线程均连续读取 `sdata[threadIdx.x]` 与 `sdata[threadIdx.x + s]`，不仅保持了完美的 Warp 执行一致性（无分支发散），而且每一轮的共享内存访问均为连续步长 1，彻底消除了 Bank 冲突。

---

## 八、本讲核心总结（Recap）

本讲完整贯通了 GPU 体系结构与 CUDA 并行编程的核心知识主线：

- **CUDA 编程模型与 GPU 微架构**：三维线程网格抽象、主机/设备分离内存模型、线程块无关性假设与 SM 硬件动态调度；
- **五大核心 GPU 性能优化技术**：
  1. **一致 Warp 执行（Coherent Warps）**：消除或隔离 Warp 内控制流分支发散；
  2. **合并内存访问（Coalesced Memory Access）**：组织相邻线程访问连续全局内存地址，榨干 HBM 带宽；
  3. **共享内存 Bank 冲突消除（Shared Memory Bank Conflict Avoidance）**：避免多通道碰撞同一片上存储体导致访问串行化；
  4. **Warp 级优化与多级分块（Warp-Level Optimizations & Multi-Level Tiling）**：利用寄存器与共享内存两级旋钮（$V, L$）最大化数据复用；
  5. **Tensor Core 硬件加速**：借助专用矩阵乘加单元释放现代 GPU 的极限算力。
