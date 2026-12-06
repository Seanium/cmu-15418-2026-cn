本讲（CMU 15-418 / 15-618 Fall 2026，原课件标注为 Lecture 5 & 6，共 83 页官方幻灯片）系统剖析现代 GPU 体系结构与 CUDA 并行编程模型。课程首先回溯 GPU 从 3D 实时图形渲染与可编程着色管线演化为通用并行计算平台（GPGPU）的历史脉络，解析 SIMD 执行模型、CPU 与 GPU 的芯片微架构差异以及从 GTX 980 到 H100 的硬件演进；接着完整阐述 CUDA 的线程层次结构（Grid、Block、Thread）、主客端代码与地址空间分离、条件分支发散、设备端三级内存模型、一维卷积共享内存优化、同步原语，以及硬件流式多处理器（SM）上的线程块动态调度、Warp 调度与 Tensor Core 矩阵计算单元；最后通过**矩阵乘法**（GEMM）与**并行归约**（Parallel Reduction）两大核心机器学习系统案例，逐步展开寄存器分块、共享内存协作分块、无发散 Warp 调度、合并访存与共享内存存储体（Bank）冲突消除等关键优化技术。

## 1. 从 3D 图形渲染到通用 GPU 计算（Slides 01–08）

### Slide 01 · 课程封面：GPU 架构与 CUDA 编程

![Slide 01：GPU 架构与 CUDA 编程](/assets/slides/05_cuda_programming/slide-01.jpg)

**并行计算机体系结构与编程**（Parallel Computer Architecture and Programming）  
CMU 15-418 / 15-618，2026 年秋季学期

**第 5 & 6 讲：GPU 体系结构与 CUDA 编程**  
*Lecture 5 & 6: GPU Architecture & CUDA Programming*

---

### Slide 02 · GPU 的原始设计目标：3D 图形渲染

![Slide 02：GPU 的原始设计目标——3D 图形渲染](/assets/slides/05_cuda_programming/slide-02.jpg)

**GPU 最初的设计目标：3D 渲染**（What GPUs were originally designed to do: 3D rendering）

图示以经典的犹他茶壶（Utah Teapot）为例，左侧展示三维三角形线框网格，右侧通过箭头指向带有金属高光反射与桌面阴影的逼真渲染成品图。

- **输入**：对三维场景的描述，包括三维表面几何（例如三角形网格，triangle mesh）、表面材质、光源、相机视角等。
- **输出**：该三维场景的渲染图像。
- **渲染任务的简化定义**：计算三维网格中的每一个三角形，分别对输出图像中每一个像素的外观产生何种贡献？

*图片来源：Henrik Wann Jensen*

---

### Slide 03 · 当代 3D 图形渲染实例

![Slide 03：当代 3D 图形渲染（Unreal Engine 5）](/assets/slides/05_cuda_programming/slide-03.jpg)

**当今的 3D 图形技术**（3D Graphics Today）

本页展示了一幅基于 **Unreal Engine 5**（虚幻引擎 5）实时渲染的电影级 3D 洞穴巨像场景截图：画面中包含极高几何复杂度的岩石与雕像网格、精细的表面纹理、复杂的全局光照与明暗阴影细节，直观展现现代 GPU 在实时高保真 3D 图形渲染上的惊人吞吐能力。

---

### Slide 04 · 图形着色语言与可编程渲染管线

![Slide 04：图形着色语言与可编程渲染管线](/assets/slides/05_cuda_programming/slide-04.jpg)

**图形着色语言**（Graphics shading languages）

允许应用程序通过编程方式指定材质与光照，从而扩展图形渲染管线的功能！

- 支持材质（materials）的多样性；
- 支持光照条件（lighting conditions）的多样性。

程序员提供称为**着色器**（shaders）的小型程序，用于定义管线中特定阶段的处理逻辑：

- 渲染管线将着色器函数映射（map）到输入数据流的所有元素上并行执行。

**右侧图形渲染管线流程图解析**（自上而下，其中深灰色方框表示固定功能阶段，黄色高亮并由红色箭头指向的两个阶段表示**可编程着色器阶段**）：

1. **输入顶点缓冲区**（Input vertex buffer）
2. → **顶点生成**（Vertex Generation）→ 输出**三维顶点流**（3D vertex stream）
3. → **顶点处理**（Vertex Processing，黄色高亮，可编程阶段）→ 输出**投影后顶点流**（Projected vertex stream）
4. → **图元生成**（Primitive Generation）→ 输出**图元流**（Primitive stream）
5. → **片元生成 / “光栅化”**（Fragment Generation / "Rasterization"）→ 输出**片元流**（Fragment stream）
6. → **片元处理**（Fragment Processing，黄色高亮，可编程阶段）→ 输出**着色片元流**（Colored fragment stream）
7. → **像素操作**（Pixel Operations）
8. → 写入**输出图像缓冲区（像素）**（Output image buffer (pixels)）

---

### Slide 05 · 片元着色器程序示例

![Slide 05：GLSL 片元着色器程序示例](/assets/slides/05_cuda_programming/slide-05.jpg)

**片元着色器程序示例** \*（Example fragment shader program \*）

- 针对每一个片元（即被三角形覆盖的每一个像素）运行一次。
- **OpenGL 着色语言（GLSL）着色器程序**：用于定义片元处理阶段的行为。

```glsl
uniform sampler2D myTexture;   // 只读全局变量（read-only global variables）
uniform float3 lightDir;       // 只读全局变量（read-only global variables）
varying vec3 norm;             // 每片元输入（per-fragment inputs）
varying vec2 uv;               // 每片元输入（per-fragment inputs）

void myFragmentShader()        // “片元着色器”（即映射到输入片元流的核函数）
{
    vec3 kd = texture2D(myTexture, uv);
    kd *= clamp(dot(lightDir, norm), 0.0, 1.0);
    return vec4(kd, 1.0);      // 每片元输出：该像素处的 RGBA 表面颜色
}
```

**代码与右侧图示要点标注**：

- `uniform` 变量（`myTexture`、`lightDir`）：**只读全局变量**。右侧二维网格示意图说明 `myTexture` 是一张以 $(u, v)$ 为坐标轴的二维纹理贴图（texture map）。
- `varying` 变量（`norm`、`uv`）：**每片元输入**，分别代表当前片元的法向量与纹理坐标。
- `myFragmentShader()` 函数体：**片元着色器**（亦即映射到输入片元流上的核函数，kernel function）。
- `return vec4(kd, 1.0);`：**每片元输出**，给出该像素处的 RGBA 表面颜色。

> \* 脚注：这段代码的语法与具体细节对 15-418 课程本身并不重要；真正重要的是它体现的编程范式——**一个作用于输入数据流上的核函数（kernel function）**。

---

### Slide 06 · 2001–2003 年间的关键洞察：数据并行与 CPU 频率瓶颈

![Slide 06：2001–2003 年间的关键洞察与 Intel CPU 发展趋势图](/assets/slides/05_cuda_programming/slide-06.jpg)

**约 2001–2003 年间的观察**（Observation circa 2001–2003）

- 这些 GPU 是**速度极快**的处理器，擅长对大规模数据集合（顶点流、片元流与像素流）执行**完全相同的计算**（着色器程序）。
- 等等！这听起来非常像**数据并行**（data-parallelism）！
- 我还记得 20 世纪 90 年代那些昂贵而奇特的超级计算机里用过数据并行。

**右侧图表解析**：《Intel CPU 发展趋势》（Intel CPU Trends，数据来源：Intel、Wikipedia、K. Olukotun），横轴为年份（1970–2010），纵轴为对数刻度，标注了 386、Pentium、Pentium 4、Dual-Core Itanium 2 等代表性处理器节点：

- **晶体管数量（千个，绿色曲线）**：持续沿摩尔定律呈指数级攀升；
- **时钟频率**（MHz，深蓝色曲线）、**功耗**（W，浅蓝色曲线）与**单周期指令吞吐 / ILP 性能**（紫色曲线）：在 2003–2005 年附近全部趋于平缓甚至停滞。

这一历史背景解释了为何研究者在 2001–2003 年前后转向 GPU 寻求新的算力突破口。

---

### Slide 07 · 早期 GPU 科学计算的“巧妙变通”

![Slide 07：早期基于 GPU 的科学计算变通技巧](/assets/slides/05_cuda_programming/slide-07.jpg)

**巧妙变通（Hack）！早期基于 GPU 的科学计算**（Hack! early GPU-based scientific computation）

1. 将 OpenGL 的输出图像尺寸设置为目标输出数组的尺寸（例如 $512 \times 512$）。
2. **渲染 2 个恰好铺满整个屏幕的三角形**（每个像素执行一次着色器计算 $=$ 每个输出数组元素执行一次着色器计算）。
3. 如此一来，我们就能把 GPU 当作一个**数据并行编程系统**来使用。
4. 片元着色器函数将被自动映射并并行执行在 $512 \times 512$ 个元素的集合之上。
5. 这确实是一种 **Hack**！

**右侧几何示意图**：一个 $512 \times 512$ 的正方形渲染区域沿对角线被划分为两个直角三角形，四个顶点坐标依次为 $v_0=(0, 0)$、$v_1=(512, 0)$、$v_2=(512, 512)$ 与 $v_3=(0, 512)$。

---

### Slide 08 · 2002–2003 年的“GPGPU”里程碑

![Slide 08：2002–2003 年的 GPGPU 代表性工作](/assets/slides/05_cuda_programming/slide-08.jpg)

**“GPGPU” 2002–2003**

**GPGPU** $=$ **GPU 通用计算**（"general purpose" computation on GPUs）

页面展示了三项利用早期可编程图形硬件完成非传统通用计算的开创性研究成果及其可视化效果图：

- **耦合映像格子仿真**（Coupled Map Lattice Simulation，[Harris 02]）：左上图示展示三维流体与反应扩散网格仿真结果；
- **可编程图形硬件上的光线追踪**（Ray Tracing on Programmable Graphics Hardware，[Purcell 02]）：左下图示展示斯坦福兔子在不同光线追踪阴影与材质着色阶段下的渲染效果；
- **稀疏矩阵求解器**（Sparse Matrix Solvers，[Bolz 03]）：右侧图示展示基于稀疏线性系统求解实现的流体涡街演化过程。

---

## 2. SIMD 执行模型与现代 GPU 体系结构概览（Slides 09–17）

### Slide 09 · 单指令多数据（SIMD）：从 SISD 到 SIMD

![Slide 09：从传统 SISD 处理器到现代 SIMD 处理器](/assets/slides/05_cuda_programming/slide-09.jpg)

**单指令多数据**（Single Instruction, Multiple Data）

图示通过左右结构框图对比了两类处理器核心的组织方式：

- **左侧：传统单指令单数据（SISD）处理器**（Conventional single instruction, single data processor）
  - 包含 1 个**取指/译码单元**（Fetch/Decode）、1 个**算术逻辑单元**（ALU (Execute)）以及 1 份标量**执行上下文**（Execution Context，即少量标量寄存器）。
- **右侧：现代单指令多数据（SIMD）处理器**（Modern single instruction, multiple data processor）
  - 保留单个**取指/译码单元**（Fetch/Decode），但下方扩展为 **8 个并行 ALU**（`ALU 0` 至 `ALU 7`），并配备更宽的向量化**执行上下文**（Execution Context），同时存放 8 路数据通道各自的寄存器状态。

---

### Slide 10 · SIMD 的核心原理与算力扩展

![Slide 10：SIMD 广播执行机制](/assets/slides/05_cuda_programming/slide-10.jpg)

**单指令多数据**（Single Instruction, Multiple Data）

- **同一条指令**被广播并在所有 ALU 上并行执行；
- **增加 ALU 数量**即可直接提升处理器的计算能力（而无需成比例地复制昂贵的取指与译码控制逻辑）。

右侧沿用 8 路 SIMD 核心结构图（1 个 Fetch/Decode 控制单元驱动 `ALU 0`–`ALU 7` 与宽执行上下文）。

---

### Slide 11 · 基础 GPU 体系结构

![Slide 11：基础 GPU 体系结构概览](/assets/slides/05_cuda_programming/slide-11.jpg)

**基础 GPU 体系结构**（Basic GPU Architecture）

- **多核芯片**（Multi-core chip）：左侧示意图中集成了 $4 \times 4 = 16$ 个并行处理器核心；
- **单核内 SIMD 执行**：单个核心内部包含多个执行单元（如图中每个核心内的 8 个黄色 ALU），同步执行同一条指令；
- **单核内多线程执行**：单个核心内部维护多套执行上下文（如图中每个核心底部的 4 块蓝色上下文区域），并发执行多个硬件线程以隐藏访存与执行延迟。

**片外存储连接**：左侧多核计算芯片通过高达 **~1 TB/s** 吞吐量的双向高带宽互联总线，连接至右侧的 **HBM**（High Bandwidth Memory，高带宽显存）。

---

### Slide 12 · CPU–GPU 系统部署形态

![Slide 12：CPU 与 GPU 的系统部署形态](/assets/slides/05_cuda_programming/slide-12.jpg)

**CPU–GPU 硬件配置形态**（CPU – GPU Setup）

页面从左到右展示了三种典型规模的 CPU–GPU 异构计算系统实物图：

1. **桌面级/工作站单卡形态**（左）：一块标准主板搭载带塔式风冷散热器的主机 CPU，并通过 PCIe 插槽接入一块独立 NVIDIA Quadro GPU 加速卡；
2. **1U / 4GPU 服务器**（中）：紧凑型 1U 机架服务器，内部前置部署 4 颗带被动散热片的数据中心级 GPU 模组；
3. **4U / 8GPU 服务器**（右）：高密度 4U 机架服务器，内部集成 8 颗高性能 GPU 模组及配套高速互联与散热子系统，是现代深度学习训练集群的主力节点形态。

---

### Slide 13 · 大规模并行计算单元：CPU 与 GPU 芯片面积对比

![Slide 13：CPU 与 GPU 芯片面积资源分配对比](/assets/slides/05_cuda_programming/slide-13.jpg)

**大规模并行计算单元**（Massive Parallel Computing Units）

图示直观对比了 **CPU**（左）与 **GPU**（右）在有限硅片面积上的晶体管预算分配哲学：

- **CPU（左侧，面向低延迟单线程性能）**：
  - 仅有少量大型计算核心（图示 4 个绿色 Core）；
  - 大量面积用于复杂的**控制逻辑**（黄色 Control，如分支预测、乱序调度）以及多层大容量片上缓存（紫色 L1 Cache、蓝色 L2 Cache 与占据显著面积的共享 L3 Cache），最下方连接片外 DRAM。
- **GPU（右侧，面向高吞吐数据并行计算）**：
  - 绝大部分硅片面积都铺满了密密麻麻的轻量级绿色计算单元阵列；
  - 每一行大量计算单元仅共享极小面积的控制单元（黄色）与片上高速缓冲/共享存储（紫色）；
  - 下方仅配备相对精简的 L2 Cache，并直接面向高带宽 DRAM（HBM）。

---

### Slide 14 · NVIDIA H100（GH100）全芯片架构

![Slide 14：NVIDIA GH100 全芯片架构图](/assets/slides/05_cuda_programming/slide-14.jpg)

**H100 体系结构**（H100 Architecture）

图示展示了完整规格的 **NVIDIA GH100** 芯片结构框图（标注参数：`8x GPC, 72x TPC, 144x SM, 48MB L2 Cache, 6144-Bit HBM, 5nm TSMC (Estimate)`；注：量产版 H100 SXM5 启用其中 132 个 SM，详见 Slide 57）：

- **顶部主机接口与调度引擎**：最上方为 `16x Lane PCIe Host Interface`（16 通道 PCIe 主机接口），其下为橙色的 **GigaThread Engine**，负责将 CUDA 线程块调度分发至各个 SM；
- **计算集群阵列**：全芯片分为上下两排共 **8 个 GPC**（Graphics Processing Cluster，图形处理集群；左上 1 个为 3D GPC，其余 7 个为 Compute GPC），合计包含 72 个 TPC（纹理处理集群）与 144 个 SM（流式多处理器）；
- **片上二级缓存**：芯片中部横向分布两大块紫色 L2 缓存，合计 **48 MB**（`24 MB L2 Cache × 2`，对应每个 512-bit 显存控制器分配 4 MB）；
- **两侧显存子系统**：芯片左右两侧各分布 3 颗 `1024-Bit HBM Stack`（合计 6 颗 HBM 堆栈、总位宽 6144-bit），分别经由 12 个 512-bit 显存控制器接入片内；
- **底部高速卡间互联**：最下方绿色条带为 **NVLinks**，用于多 GPU 之间的高带宽直接互联。

---

### Slide 15 · 流式多处理器（SM）微架构剖析

![Slide 15：SM（SMX）内部微架构图与资源清单](/assets/slides/05_cuda_programming/slide-15.jpg)

**SM 体系结构**（SM Architecture）

左侧以 NVIDIA Kepler 架构的 **SMX** 框图为例展示单个 SM 内部的详细组成（自上而下依次为：指令缓存 `Instruction Cache`、4 个 `Warp Scheduler` 及各自配套的 2 个 `Dispatch` 发射单元、`Register File (65,536 x 32-bit)`、由 `Core` / `DP Unit` / `LD/ST` / `SFU` 组成的执行单元阵列、片内互联网络 `Interconnect Network`、`64 KB Shared Memory / L1 Cache`、`48 KB Read-Only Data Cache` 以及底部的纹理单元 `Tex`）。右侧列出该 SM 的核心硬件资源：

- **执行单元**（Execution units）
  - **192 个基础功能单元**（simple FUs，执行整型与单精度浮点运算）；
  - **64 个双精度功能单元**（double-precision FUs）；
  - **32 个访存功能单元**（load-store FUs）；
  - **32 个特殊函数单元**（special-function FUs，例如 `sqrt`、`sin`、`cos` 等超越函数）。
- **片上存储结构**（Memory structures）
  - **64K 个 32 位寄存器**（即 $65{,}536 \times 32\text{-bit}$ 寄存器文件）；
  - **64 KB 片上数据存储器**，在**共享内存**（shared memory / scratchpad，暂存器）与 **L1 缓存**之间按需切分；
  - **48 KB 只读数据 / 纹理缓存**（read-only data/texture cache）。

---

### Slide 16 · GPU 架构分类：独立 GPU 与集成 GPU

![Slide 16：独立 GPU 与集成 GPU 架构对比](/assets/slides/05_cuda_programming/slide-16.jpg)

**GPU 体系结构分类**（GPU Architectures）

- **独立 GPU**（Discrete GPUs）
  - 基于 PCIe 接口的数据并行处理器；
  - 拥有独立分离的 GPU 显存（Separate GPU memory）。
  - *右侧代表芯片照片*：**NVIDIA Blackwell**，5nm 工艺，双裸片 $2 \times 750\text{ mm}^2$。
- **集成 GPU**（Integrated GPUs）
  - CPU 与 GPU 集成在同一块硅片（same die）之上；
  - 共享系统主内存（main memory）与末级缓存（last-level cache）。
  - *右侧代表芯片显微照片*：**Intel Ivy Bridge**（22nm，$160\text{ mm}^2$）与 **Apple A7**（28nm TSMC，$102\text{ mm}^2$）。
- **思考题：两者各自的优缺点是什么？（Pros/cons?）**
  - *架构权衡要点*：独立 GPU 拥有远超集成 GPU 的硅片面积、功耗预算、算力规模以及高带宽专用显存（HBM/GDDR），但受限于主机与设备之间通过 PCIe 拷贝数据的通信延迟与带宽瓶颈；集成 GPU 免去了显式主客端数据拷贝、功耗与成本极低，但受制于芯片面积与主存带宽，峰值算力相对有限。

---

### Slide 17 · 本讲提纲

![Slide 17：本讲课程提纲](/assets/slides/05_cuda_programming/slide-17.jpg)

**提纲**（Outline）

- **CUDA 编程抽象**（CUDA Programming Abstractions）
- **GPU 体系结构**（GPU Architectures）
- **案例研究 1：CUDA 中的矩阵乘法**（Case Study 1: Matrix Multiplication in CUDA）
- **案例研究 2：CUDA 中的并行归约**（Case Study 2: Parallel Reduction in CUDA）

---

## 3. CUDA 编程抽象与内存模型（Slides 18–38）

### Slide 18 · CUDA 编程语言简介与设计目标

![Slide 18：CUDA 编程语言简介](/assets/slides/05_cuda_programming/slide-18.jpg)

**CUDA 编程语言**（CUDA Programming Language）

- 于 **2007 年**随 **NVIDIA Tesla** 架构一同推出；
- 面向 GPU 编程的**类 C**（"C-like"）编程语言；
- CUDA 提供的编程抽象与现代 GPU 的硬件能力及性能特征高度契合；
- **核心设计目标**：保持**低抽象距离**（maintain low abstraction distance）——让程序员能够直观地感知并驾驭底层 GPU 的并行层次与存储特性。

---

### Slide 19 · CUDA 程序的线程层次结构

![Slide 19：CUDA 程序的线程层次结构与二维示例](/assets/slides/05_cuda_programming/slide-19.jpg)

**CUDA 程序由层次化的线程结构组成**（CUDA Programs Consist of a Hierarchy of Threads）

- 线程 ID 最高支持**三维**（下方为二维示例）。

右侧主机端代码（标注：**在 CPU 上运行 / Run on CPU**）：

```cuda
const int Nx = 12;
const int Ny = 6;

dim3 threadsPerBlock(4, 3, 1);
dim3 numBlocks(Nx/threadsPerBlock.x,
               Ny/threadsPerBlock.y, 1);

// 假设 A、B、C 是已分配的 Nx x Ny 浮点数组
// 此次调用将触发 72 个 CUDA 线程的执行：
// 共 6 个线程块，每个线程块包含 12 个线程
matrixAdd<<<numBlocks, threadsPerBlock>>>(A, B, C);
```

**左侧层次结构图解析**：

- 顶部绿色框为 **Grid**（网格），按 $3 \times 2$ 排布 6 个黄色线程块：`Block (0, 0)`、`Block (1, 0)`、`Block (2, 0)`、`Block (0, 1)`、`Block (1, 1)`、`Block (2, 1)`；
- 下方将 `Block (1, 1)` 放大展开，内部包含按 $4 \times 3$ 排布的 12 个橙色线程：`Thread (0, 0)` 至 `Thread (3, 2)`，每个线程各自是一条独立逻辑控制流；
- 右下方配有 16 核 GPU 芯片缩略图，示意该网格将被提交至 GPU 执行。

---

### Slide 20 · CUDA 线程块向 GPU 核心（SM）的映射

![Slide 20：CUDA 线程块映射至 GPU 流式多处理器](/assets/slides/05_cuda_programming/slide-20.jpg)

**CUDA 线程块映射到 GPU 核心（流式多处理器）**（CUDA Blocks Map to GPU Cores (Streaming Multiprocessors)）

左侧展示由 6 个线程块组成的 CUDA Grid（以及放大后的 12 线程 `Block (1, 1)`），右侧展示由 $4 \times 4 = 16$ 个核心构成的 **GPU** 硬件芯片。执行时，CUDA 运行时与硬件调度器以**线程块**（Block）为基本分配单位，将网格中的各个线程块映射到 GPU 的各个流式多处理器（SM）上并发执行。

---

### Slide 21 · 网格（Grid）、线程块（Block）与线程（Thread）的内置维度与索引

![Slide 21：Grid、Block 与 Thread 的内置维度和坐标索引](/assets/slides/05_cuda_programming/slide-21.jpg)

**网格、线程块与线程**（Grid, Block, and Thread）

CUDA 为核函数中的每个线程提供四个内置三维结构体变量（含 `.x`、`.y`、`.z` 三个分量）：

- `gridDim`：网格（Grid）的维度（包含多少个线程块）；
- `blockIdx`：当前线程块在网格中的索引；
- `blockDim`：线程块（Block）的维度（每个块包含多少个线程）；
- `threadIdx`：当前线程在其所属线程块内的索引。

**红色强调备注**：我们始终有（概念上单个网格、单个线程不可再分）：

- `gridIdx = (1, 1, 1)`
- `threadDim = (1, 1, 1)`

**右侧图示解析（CUDA Grid）**：展示一个 `gridDim = (3, 3, 1)` 的二维网格，网格水平跨度为 `gridDim.x`，垂直跨度为 `gridDim.y`，内含 `blockIdx (0, 0)` 到 `blockIdx (2, 2)` 共 9 个线程块；每个线程块尺寸为 `blockDim.x × blockDim.y = 3 × 3`，内部每个单元格标明了对应的 `threadIdx`，从 `(0, 0)` 到 `(2, 2)`。

---

### Slide 22 · CUDA 基础语法：主机启动与设备核函数

![Slide 22：CUDA 基础语法——主机端启动与设备端核函数](/assets/slides/05_cuda_programming/slide-22.jpg)

**CUDA 基础语法**（Basic CUDA syntax）

**主机端（Host）——串行执行：作为普通 C/C++ 应用程序的一部分运行在 CPU 上**

```cuda
const int Nx = 12;
const int Ny = 6;

dim3 threadsPerBlock(4, 3, 1);
dim3 numBlocks(Nx/threadsPerBlock.x,
               Ny/threadsPerBlock.y, 1);

// 假设 A、B、C 是已分配的 Nx x Ny 浮点数组
// 此次调用将触发 72 个 CUDA 线程的执行：
// 共 6 个线程块，每个线程块包含 12 个线程
matrixAdd<<<numBlocks, threadsPerBlock>>>(A, B, C);
```

- **红色箭头指向 `<<<numBlocks, threadsPerBlock>>>` 启动语句**：
  - 批量启动大量 CUDA 线程（Bulk launch of many CUDA threads）；
  - 即“启动一个由 CUDA 线程块构成的网格”（"launch a grid of CUDA thread blocks"）；
  - 当所有线程都终止后该调用返回（注：在概念模型中视作同步屏障，详见 Slide 38）。

**设备端（Device）——CUDA 核函数：在多个 CUDA 核心上并行执行**

```cuda
// 核函数定义
__global__ void matrixAdd(float A[Ny][Nx],
                          float B[Ny][Nx],
                          float C[Ny][Nx])
{
    int i = blockIdx.x * blockDim.x + threadIdx.x;
    int j = blockIdx.y * blockDim.y + threadIdx.y;

    C[j][i] = A[j][i] + B[j][i];
}
```

- `__global__` 修饰符表明这是一个运行在 GPU 上的 CUDA 核函数（kernel function）；
- 每个线程根据自身在块内的位置（`threadIdx`）以及所在块在网格中的位置（`blockIdx`），计算出自己在整个网格中的全局二维线程坐标 `(i, j)`。

---

### Slide 23 · 主机代码与设备代码的静态显式分离

![Slide 23：主机代码与设备代码的静态显式分离](/assets/slides/05_cuda_programming/slide-23.jpg)

**主机代码与设备代码的清晰分离**（Clear Separation of Host and Device Code）

- 程序执行划分为**主机代码**（Host code）与**设备代码**（Device code）的过程，是由程序员**静态**（statically）指定的。

**主机端代码（"Host" code：在 CPU 上串行执行）**：

```cuda
const int Nx = 12;
const int Ny = 6;

dim3 threadsPerBlock(4, 3, 1);
dim3 numBlocks(Nx/threadsPerBlock.x,
               Ny/threadsPerBlock.y, 1);

// 假设 A、B、C 是已分配的 Nx x Ny 浮点数组
// 此次调用将执行 72 个线程（6 个块，每块 12 个线程）
matrixAddDoubleB<<<numBlocks, threadsPerBlock>>>(A, B, C);
```

**设备端代码（"Device" code：在 GPU 上 SIMD 并行执行）**：

```cuda
__device__ float doubleValue(float x)
{
    return 2 * x;
}

// 核函数定义
__global__ void matrixAddDoubleB(float A[Ny][Nx],
                                 float B[Ny][Nx],
                                 float C[Ny][Nx])
{
    int i = blockIdx.x * blockDim.x + threadIdx.x;
    int j = blockIdx.y * blockDim.y + threadIdx.y;
    C[j][i] = A[j][i] + doubleValue(B[j][i]);
}
```

> 其中 `__device__` 修饰的 `doubleValue` 是仅能由 GPU 设备端代码调用的辅助设备函数，而 `__global__` 修饰的 `matrixAddDoubleB` 则是可由主机端启动的核函数入口。

---

### Slide 24 · 程序中显式指定 SIMD 线程总数与越界保护

![Slide 24：显式指定线程数与数组越界保护](/assets/slides/05_cuda_programming/slide-24.jpg)

**SIMD 线程数量在程序中显式指定**（Number of SIMD Threads is Explicit in Program）

- 核函数的调用实例总数**并非**由数据集合的大小自动决定（而是由程序员显式指定的 `numBlocks` 与 `threadsPerBlk` 决定）。

**主机端启动代码**（左侧依然展示 $3 \times 2$ 线程块、每块 $4 \times 3$ 线程共 72 个线程的网格示意图）：

```cuda
const int Nx = 11; // 不是 threadsPerBlk.x (4) 的整数倍
const int Ny = 5;  // 不是 threadsPerBlk.y (3) 的整数倍

dim3 threadsPerBlk(4, 3, 1);
dim3 numBlocks(3, 2, 1);

// 假设 A、B、C 是已分配的 Nx x Ny 浮点数组
// 此次调用仍将触发 72 个 CUDA 线程的执行：
// 共 6 个线程块，每个线程块 12 个线程
matrixAdd<<<numBlocks, threadsPerBlk>>>(A, B, C);
```

**设备端核函数定义**：

```cuda
// 核函数定义
__global__ void matrixAdd(float A[Ny][Nx],
                          float B[Ny][Nx],
                          float C[Ny][Nx])
{
    int i = blockIdx.x * blockDim.x + threadIdx.x;
    int j = blockIdx.y * blockDim.y + threadIdx.y;

    // 防止数组越界访问（红色高亮）
    if (i < Nx && j < Ny)
        C[j][i] = A[j][i] + B[j][i];
}
```

> 当数据规模（$11 \times 5 = 55$）无法整除线程块尺寸时，必须向上取整启动足够的线程（$12 \times 6 = 72$），并在核函数内部显式添加 `if (i < Nx && j < Ny)` 边界守卫，避免多余线程越界读写内存。

---

### Slide 25 · 条件分支执行（一）：分支前的一致执行

![Slide 25：SIMD 条件分支执行（一）——分支前所有 ALU 并行推进](/assets/slides/05_cuda_programming/slide-25.jpg)

**条件执行该如何处理？**（What about Conditional Execution?）

右侧给出包含 `if-else` 条件分支的 CUDA 核函数（红色高亮 `if (x > 0) {`）：

```cuda
// 核函数定义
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

**左侧时间轴示意图解析**：纵轴向下表示时间（时钟周期，`Time (clocks)`），上方并排有 8 个 SIMD 执行单元（`ALU 1`、`ALU 2`、…、`ALU 8`）。在进入 `if (x > 0)` 分支之前，8 个线程同步读取各自的数据 `float x = A[i]`，所有 8 个 ALU 全部处于满载有效工作状态。

---

### Slide 26 · 条件分支执行（二）：分支条件求值与谓词掩码

![Slide 26：SIMD 条件分支执行（二）——求值得到 T/F 掩码](/assets/slides/05_cuda_programming/slide-26.jpg)

**条件执行该如何处理？**（What about Conditional Execution?）

核函数代码与上一页相同。本步进入条件判断 `if (x > 0)`：

- **左侧时间轴示意图解析**：8 个 ALU 并行对其各自数据 `x` 计算条件表达式 `x > 0`，产生一组 8 位布尔谓词结果（执行掩码）：
  - `ALU 1`: **T**（真）
  - `ALU 2`: **T**（真）
  - `ALU 3`: **F**（假）
  - `ALU 4`: **T**（真）
  - `ALU 5`–`ALU 8`: **F**（假）

由于不同数据通道的判断结果不一致，同一组 SIMD 线程发生了**分支分化**。

---

### Slide 27 · 条件分支执行（三）：屏蔽 ALU 输出与最坏性能退化

![Slide 27：SIMD 条件分支执行（三）——掩码屏蔽 ALU 输出与 1/8 性能退化](/assets/slides/05_cuda_programming/slide-27.jpg)

**屏蔽（丢弃）ALU 的输出**（Mask (discard) Output of ALU）

由于 SIMD 单元在同一时钟周期只能广播**一条**指令，硬件必须串行化执行两个分支路径，并通过掩码屏蔽不满足条件的通道：

1. **执行 `if` 分支（橙色高亮 `x = 2.0f * x;`）**：仅条件为 **T** 的 `ALU 1`、`ALU 2`、`ALU 4` 有效执行并提交结果；其余 5 个条件为 **F** 的 ALU 被标记为红色叉号（`×`），其输出被屏蔽丢弃；
2. **执行 `else` 分支（浅蓝色高亮 `x = exp(x, 5.0f);`）**：仅条件为 **F** 的 `ALU 3` 与 `ALU 5`–`ALU 8` 有效执行；此时 `ALU 1`、`ALU 2`、`ALU 4` 被标记为红色叉号（`×`）并闲置。

**底部警示结论**：

- **并非所有 ALU 都在做有效工作！**（Not all ALUs do useful work!）
- **最坏情况：仅达到峰值性能的 $1/8$**（Worst case: 1/8 peak performance；注：在 32 线程的真实 NVIDIA Warp 中，最坏情况将退化至峰值性能的 $1/32$）。

---

### Slide 28 · 条件分支执行（四）：分支汇合后恢复满载性能

![Slide 28：SIMD 条件分支执行（四）——分支结束后恢复满载性能](/assets/slides/05_cuda_programming/slide-28.jpg)

**分支结束之后：以全速性能继续执行**（After Branch: Continue at Full Performance）

当 `if` 与 `else` 两条路径都执行完毕后，所有线程在分支后的汇聚点（`A[i] = x;`）重新汇合（reconverge）：

- **左侧时间轴示意图解析**：在橙色与浅蓝色交替掩码阶段结束后，下方所有 8 个 ALU（`ALU 1` 至 `ALU 8`）再次恢复一致的深灰色满载执行状态，重新以 100% SIMD 效率继续执行后续指令。

---

### Slide 29 · 关键术语：一致执行与分支发散

![Slide 29：关键术语——一致执行与分支发散](/assets/slides/05_cuda_programming/slide-29.jpg)

**核心术语**（Terminology）

- **一致执行**（Coherence execution）
  - 相同的指令序列作用于所有数据元素；
  - 是高效利用 GPU 算力的必要条件。
- **发散执行**（Divergent execution）
  - 缺乏一致执行的现象（同一组 SIMD 线程走入不同控制流路径）；
  - 在编写 CUDA 程序时应尽可能减少甚至消除。

---

### Slide 30 · CUDA 内存模型（一）：主机与设备的执行划分

![Slide 30：CUDA 内存模型——主机端与设备端划分](/assets/slides/05_cuda_programming/slide-30.jpg)

**CUDA 内存模型**（CUDA Memory Model）

图示用一条黄色虚线将整个异构计算系统划分为上下两个执行域：

- **上方（浅橙色框）**：**主机端（Host）**——在 CPU 上串行执行；
- **下方（浅绿色框）**：**CUDA 设备端（CUDA Device）**——在 GPU 上进行 SIMD 并行执行。

---

### Slide 31 · CUDA 内存模型（二）：相互独立的主机与设备地址空间

![Slide 31：主机内存地址空间与设备内存地址空间相互隔离](/assets/slides/05_cuda_programming/slide-31.jpg)

**CUDA 内存模型**（CUDA Memory Model）

在上一页的执行域划分之上，进一步标出两者各自独立的内存地址空间：

- **主机内存地址空间**（Host memory address space，位于 Host 域内）；
- **设备内存地址空间**（Device memory address space，位于 CUDA Device 域内）。

**右侧核心规则：相互独立的主机与设备地址空间**（Distinct host and device address spaces）：

- **无法**从设备端直接访问主机内存（Cannot access host memory from device）；
- **无法**从主机端直接访问设备内存（Cannot access device memory from host）。

---

### Slide 32 · `cudaMemcpy`：在主机与设备之间搬运数据

![Slide 32：使用 cudaMalloc 与 cudaMemcpy 在主机与设备间传递数据](/assets/slides/05_cuda_programming/slide-32.jpg)

**`cudaMemcpy`：在主机与设备之间搬运数据**（cudaMemcpy: Move Data Between Host and Device）

右侧主机端代码示例展示了显式分配设备显存并从主机拷贝数据到设备的标准流程：

```cuda
float* A = new float[N];

// 填充主机地址空间指针 A 指向的数组
for (int i=0; i<N; i++)
    A[i] = (float)i;

int bytes = sizeof(float) * N;
float* deviceA;                   // 在设备地址空间中
cudaMalloc(&deviceA, bytes);      // 分配缓冲区

// 将主机数据拷贝至 deviceA（红色高亮）
cudaMemcpy(deviceA, A, bytes, cudaMemcpyHostToDevice);

// 注意：在此处访问 deviceA[i] 是非法操作
// （不能在主机端直接操作 deviceA 的内容，只能在设备端代码中访问）
```

> 注：原幻灯片代码中 `for (int i=0 i<N; i++)` 与 `int bytes = sizeof(float) * N` 省略了两处分号，此处按标准 C++ 语法补全以便阅读。

---

### Slide 33 · 补充说明：统一虚拟内存（UVM）

![Slide 33：统一虚拟内存（UVM）架构示意图](/assets/slides/05_cuda_programming/slide-33.jpg)

**补充说明：统一虚拟内存**（Side Note: Unified Virtual Memory）

**统一虚拟内存**（Unified Virtual Memory，简称 UVM）示意图解析：

- 上方并列多个绿色 **GPU** 与多个蓝色 **CPU**，全部通过双向箭头连接至下方统一的灰色 **Unified Virtual Memory** 空间；
- 图示底部说明：**所有 GPU 与 CPU 共享单一的统一虚拟地址空间**（Single virtual address space shared across all GPUs and CPUs）。

> 在 UVM（如通过 `cudaMallocManaged` 分配）支持下，运行时与驱动层按需在 CPU 内存与 GPU 显存之间自动迁移内存页，降低了跨空间编程复杂度，但理解底层显式数据迁移与局部性对极致性能调优依然至关重要。

---

### Slide 34 · CUDA 设备端三级内存模型

![Slide 34：CUDA 设备端三级内存模型](/assets/slides/05_cuda_programming/slide-34.jpg)

**CUDA 设备内存模型**（CUDA Device Memory Model）

- 核函数可以访问**三种截然不同的内存类型**（Three distinct types of memory available to kernels）：

图示中部为包含 6 个线程块（`Block (0, 0)` 至 `Block (2, 1)`）的 `Grid 0`，左右两侧分别标示三级存储作用域：

1. **每线程私有内存**（Per-thread private memory）：仅对单个线程可读可写（对应寄存器及溢出时的本地内存）；
2. **每线程块共享内存**（Per-block shared memory）：对该线程块内的所有线程可读可写（片上高速 SRAM）；
3. **设备全局内存**（Device global memory）：对网格内的所有线程可读可写（片外大容量显存，如 HBM/GDDR）。

**红色提问与解答**：

- **为什么需要共享内存？**（Why shared memory?）
- **为了实现同一个线程块内各线程之间的高效协作**（Enable cooperation across threads in a block），例如共享复用从全局内存加载的数据，大幅减少昂贵的片外访存次数。

---

### Slide 35 · CUDA 编程示例：一维卷积（1D Convolution）

![Slide 35：一维卷积（3 点滑动平均）计算示意图](/assets/slides/05_cuda_programming/slide-35.jpg)

**CUDA 编程示例：一维卷积**（CUDA Programming Example: 1D Convolution）

图示展示长度为 10 的输入数组 `input[0..9]` 与长度为 8 的输出数组 `output[0..7]` 之间的滑窗映射关系：

- `input[0]`、`input[1]`、`input[2]` 通过箭头汇聚生成 `output[0]`；
- `input[1]`、`input[2]`、`input[3]` 通过箭头汇聚生成 `output[1]`；
- 依此类推，相邻输出元素的输入窗口存在显著重叠（每个中间输入元素会被连续 3 个输出元素重复读取）。

计算公式为：

```cuda
output[i] = (input[i] + input[i+1] + input[i+2]) / 3.f;
```

---

### Slide 36 · 一维卷积（版本一：直接访问全局内存）

![Slide 36：一维卷积版本一——每线程直接读取全局内存](/assets/slides/05_cuda_programming/slide-36.jpg)

**一维卷积（版本一）**（1D Convolution (Version 1)）

**顶部数组映射图**：输入数组包含 $N+2$ 个元素（`input[0]` 至 `input[N+1]`），输出数组包含 $N$ 个元素（`output[0]` 至 `output[N-1]`）。其中第 0 个线程块负责计算 `output[0]` 至 `output[127]`，需要读取 `input[0]` 至 `input[129]` 共 130 个输入元素；最后一个线程块负责 `output[N-128]` 至 `output[N-1]`，读取 `input[N-128]` 至 `input[N+1]`。

**主机端启动代码**：

```cuda
int N = 1024 * 1024;
cudaMalloc(&devInput, sizeof(float) * (N+2)); // 在设备显存中分配输入数组
cudaMalloc(&devOutput, sizeof(float) * N);    // 在设备显存中分配输出数组

// 在此处正确初始化 devInput 的内容 ...

convolve<<<N/THREADS_PER_BLK, THREADS_PER_BLK>>>(N, devInput, devOutput);
```

**设备端核函数**：

```cuda
#define THREADS_PER_BLK 128

__global__ void convolve(int N, float* input, float* output) {
    int index = blockIdx.x * blockDim.x + threadIdx.x; // 线程局部变量

    // [红框标注：每个线程计算一个输出元素的结果]
    float result = 0.0f; // 线程局部变量
    for (int i=0; i<3; i++)
        result += input[index + i];

    output[index] = result / 3.f;
}
```

> 在版本一中，每个线程块内的 128 个线程各自直接从全局内存读取 3 次，整个线程块共发起 $3 \times 128 = 384$ 次全局内存读取，而实际上该块所需的输入支撑区域仅有 130 个元素，存在大量冗余的全局内存访问。

---

### Slide 37 · 一维卷积（版本二：复用共享内存）

![Slide 37：一维卷积版本二——协作加载并复用共享内存](/assets/slides/05_cuda_programming/slide-37.jpg)

**一维卷积（复用共享内存）**（1D Convolution (Reused Shared Memory)）

主机端启动代码与版本一完全一致；设备端核函数引入了块内共享内存 `support` 数组：

```cuda
#define THREADS_PER_BLK 128

__global__ void convolve(int N, float* input, float* output) {
    int index = blockIdx.x * blockDim.x + threadIdx.x; // 线程局部变量

    // [红框 1：所有线程协作将本块的支撑区域从全局内存加载到共享内存]
    // [总共仅需 130 次全局访存，而非 3 * 128 = 384 次]
    __shared__ float support[THREADS_PER_BLK+2];       // 每线程块共享分配
    support[threadIdx.x] = input[index];
    if (threadIdx.x < 2) {
        support[THREADS_PER_BLK + threadIdx.x] = input[index+THREADS_PER_BLK];
    }

    // [红线标注：块内同步屏障（等待本块所有线程到达）]
    __syncthreads();

    // [红框 2：每个线程从高速共享内存中计算一个输出元素的结果]
    float result = 0.0f; // 线程局部变量
    for (int i=0; i<3; i++)
        result += support[threadIdx.x + i];

    output[index] = result / 3.f;
}
```

**核心优化解析**：

1. **协作预取**：全部 128 个线程各自负责加载 `support[0..127]`，前 2 个线程（`threadIdx.x < 2`）额外负责加载尾部 2 个边界光晕元素 `support[128..129]`，将全局内存读取次数从 $3 \times 128 = 384$ 次大幅降至 **130 次**（降幅近 $3\times$）；
2. **同步屏障 `__syncthreads()`**：确保在任何线程开始读取相邻位置的数据之前，整块 `support[0..129]` 的加载已全部完成；
3. **共享内存复用**：随后每个线程仅访问低延迟片上共享内存完成 3 点求和。

---

### Slide 38 · CUDA 同步原语

![Slide 38：CUDA 同步原语一览](/assets/slides/05_cuda_programming/slide-38.jpg)

**CUDA 同步原语**（CUDA Synchronization Primitives）

- **`__syncthreads()`**：等待同一个线程块内的所有线程都到达此处（块内屏障同步）；
- **原子操作**（Atomic operations）：
  - 例如：`float atomicAdd(float* addr, float amount)`；
  - 全局内存与共享内存均支持原子操作。
- **主机 / 设备同步**（Host/device synchronization）：
  - 在核函数返回时，所有线程之间存在一个隐式的全局同步屏障（Implicit barrier across all threads at return of kernel）。

---

## 4. CUDA 在现代 GPU 上的编译、调度与硬件实现（Slides 39–60）

### Slide 39 · CUDA 编译目标：跨不同规模 GPU 的可移植执行

![Slide 39：CUDA 程序的跨硬件核心数可扩展性](/assets/slides/05_cuda_programming/slide-39.jpg)

**CUDA 编译**（CUDA Compilation）

- **目标**：使同一份 CUDA 程序能够无缝运行在不同规格的各类 GPU 之上。

图示左右对比了两款不同档次的 GPU 芯片：

- **左侧：中端 GPU（6 个核心）**（Mid-range GPU (6 cores)）；
- **右侧：高端 GPU（16 个核心）**（High-end GPU (16 cores)）。

同一份编译好的 CUDA 程序无需修改源码，即可根据目标 GPU 的实际核心数自动伸缩利用全部硬件并行度。

---

### Slide 40 · CUDA 编译产物与核函数资源需求描述

![Slide 40：编译后的 CUDA 设备二进制内容与资源需求清单](/assets/slides/05_cuda_programming/slide-40.jpg)

**CUDA 编译**（CUDA Compilation）

左侧展示一维卷积的主机端启动语句（红线标注：**启动 8K 个线程块 / Launch 8K thread blocks**，即 $1024 \times 1024 / 128 = 8192$ 个线程块）以及设备端 `convolve` 核函数源码。

右侧列出**一份编译完成的 CUDA 设备二进制文件所包含的内容**（A compiled CUDA device binary includes）：

- **程序正文**（Program text / instructions，即 GPU 机器指令或 PTX）；
- **关于所需硬件资源的元数据信息**（Information about required resources）：
  - 每个线程块需要 **128 个线程**；
  - 每个线程需要 **8 字节的本地/寄存器数据**（对应 `index` 与 `result` 两个 4 字节变量）；
  - 每个线程块需要 **130 个 `float`（即 520 字节）的共享内存空间**。

---

### Slide 41 · CUDA 线程块动态调度机制

![Slide 41：CUDA 硬件线程块动态调度器工作原理](/assets/slides/05_cuda_programming/slide-41.jpg)

**CUDA 线程块调度**（CUDA Thread Block Scheduling）

- **CUDA 的核心假设**（Major CUDA assumption，红色高亮）：**线程块可以按任意顺序执行**（线程块之间不存在依赖关系）。
- GPU 采用一种尊重资源约束的**动态调度策略**（dynamic scheduling policy），将各个线程块动态映射到可用的 GPU 核心（SM）上。

**右侧架构示意图解析**：

- **上方**：由核函数启动指定的 **8K 个 `convolve` 线程块网格**，每个块的资源需求为：128 个线程、520 字节共享内存、1024 字节（$128 \times 8\text{ B}$）本地存储；
- **中部**：GPU 内的专用硬件单元（Special HW in GPU）——**线程块调度器**（Thread block scheduler），从待执行队列中将线程块动态派发到下方 4 个 SM 核心；
- **下方**：每个 SM 核心内部包含计算单元、线程上下文和各自独立的片上 `Shared mem`，所有核心共享最底部的 `Device global memory (DRAM)`。

---

### Slide 42 · GPU 核心剖析：流式多处理器（SM）资源上限

![Slide 42：流式多处理器（SM）内部结构与资源上限](/assets/slides/05_cuda_programming/slide-42.jpg)

**单个 GPU 核心：流式多处理器**（A GPU Core: Streaming Multiprocessor）

**SM 资源上限**（SM resource limits）：

- **最大驻留 Warp 执行上下文数**：**64**（最多可同时驻留 $64 \times 32 = 2\text{K}$ 个 CUDA 线程）；
- **共享内存容量**：**96 KB**。

**下方 SM 内部微架构框图解析**：

- **左侧**：`Warp execution contexts (max 64) (256 KB)`，自上而下排布 `Warp 0`、`Warp 1`、`Warp 2`、…、`Warp 63` 的寄存器文件上下文；
- **中列**：**4 组 Warp 选择器**（Warp Selector），每组包含 **2 个取指/译码单元**（Fetch/Decode），下方配有 **2 块 L1 缓存**（L1 cache）；
- **右侧上方**：**4 组 32 宽 SIMD 功能单元**（每组由 $2 \times 16 = 32$ 个黄色 ALU 组成，全 SM 共 128 个 ALU）。红框圈出顶部一组并标注：**SIMD 功能单元，控制逻辑在 32 个单元间共享（每时钟周期执行 1 次乘加运算 `1 MUL-ADD per clock`）**；
- **右侧下方**：**96 KB“共享”内存**（"Shared" memory (96 KB)）。

---

### Slide 43 · 在单个 SM 上运行线程块与 Warp 调度

![Slide 43：在 SM 上运行线程块及每时钟周期 Warp 调度](/assets/slides/05_cuda_programming/slide-43.jpg)

**在 SM 上运行一个线程块**（Running a Thread Block on an SM）

- **Warp（线程束）**：由 **32 个 CUDA 线程**组成的一组线程，共享同一条指令流。
  - 一个 `convolve` 线程块由 **4 个 Warp** 执行（$4\text{ warps} \times 32\text{ threads/warp} = 128\text{ threads}$）。
- **SM 在每个时钟周期的操作**（SM operation each clock）：
  - 从驻留在 SM 上的最多 64 个 Warp 中，选出最多 **4 个可运行的 Warp**（体现**线程级并行**，thread-level parallelism）；
  - 为每个被选中的 Warp 选出最多 **2 条可执行的指令**（体现**指令级并行**，instruction-level parallelism，对应每个 Warp Selector 内的双 Fetch/Decode 单元）。

下方附有与 Slide 42 相同的 SM 结构图以对照 4 个 Warp Selector 与双发射机制。

---

### Slide 44 · CUDA 核函数执行追踪（初始设定：双 SM GPU）

![Slide 44：双 SM GPU 运行 convolve 核函数的初始状态](/assets/slides/05_cuda_programming/slide-44.jpg)

**运行一个 CUDA 核函数**（Running a CUDA Kernel）

- **`convolve` 核函数的资源需求**：
  - 每个线程块执行 **128 个 CUDA 线程**；
  - 每个线程块分配 $130 \times 4 = 520$ 字节的共享内存。
- 假设主机端启动 **1000 个线程块**：

```cuda
#define THREADS_PER_BLK 128
convolve<<<N/THREADS_PER_BLK, THREADS_PER_BLK>>>(N, input_array, output_array);
```

- 将该程序运行在一块**双 SM（Core 0 与 Core 1）的简化 GPU** 上。

**下方硬件初始状态图示**：`Core 0` 与 `Core 1` 结构完全对称，各自包含 1 个 `Fetch/Decode`、32 个 SIMD ALU、可容纳 **384 个 CUDA 线程**（12 个 Warp）的执行上下文存储空间，以及容量为 **1.5 KB** 的“共享”内存存储空间；当前两核均为空闲状态。

---

### Slide 45 · CUDA 核函数执行追踪（步骤 1：主机向设备下发核函数）

![Slide 45：步骤 1——主机将核函数任务发送至 GPU 工作调度器](/assets/slides/05_cuda_programming/slide-45.jpg)

**运行一个 CUDA 核函数**（Running a CUDA Kernel）

- **`convolve` 核函数的资源需求**：
  - 每个线程块执行 128 个 CUDA 线程；
  - 每个线程块分配 $130 \times 4 = 512$ 字节共享内存（*注：原课件自本页至第 53 页正文笔误写为 512 字节，实际 $130 \times 4 = 520$ 字节，与下方图示标注一致*）。
- **步骤 1（Step 1）**：主机将 CUDA 核函数发送至 GPU 设备。

**图示变化**：在 `Core 0` 与 `Core 1` 上方出现 **GPU 工作调度器**（GPU Work Scheduler），接收到待执行任务命令：

- `EXECUTE: convolve`
- `ARGS: N, input_array, output_array`
- `NUM_BLOCKS: 1000`

---

### Slide 46 · CUDA 核函数执行追踪（步骤 2：调度器将 Block 0 映射至 Core 0）

![Slide 46：步骤 2——Block 0 映射至 Core 0](/assets/slides/05_cuda_programming/slide-46.jpg)

**运行一个 CUDA 核函数**（Running a CUDA Kernel）

- **`convolve` 核函数的资源需求**：每块 128 个线程、520 字节共享内存（原页正文写作 512 字节）。
- **步骤 2（Step 2）**：调度器将 **Block 0** 映射到 **Core 0**（为其预留 128 个线程的执行上下文以及 520 字节的共享内存）。

**图示变化**：`Core 0` 中以红色高亮新分配的资源：

- 执行上下文区：`Block 0 (contexts 0-127)`；
- 共享内存区：`Block 0: support (520 bytes)`。
- `Core 1` 仍为空闲。

---

### Slide 47 · CUDA 核函数执行追踪（步骤 3a：将 Block 1 映射至 Core 1）

![Slide 47：步骤 3a——Block 1 映射至 Core 1](/assets/slides/05_cuda_programming/slide-47.jpg)

**运行一个 CUDA 核函数**（Running a CUDA Kernel）

- **`convolve` 核函数的资源需求**：每块 128 个线程、520 字节共享内存（原页正文写作 512 字节）。
- **步骤 3（Step 3）**：调度器继续将线程块映射到可用的执行上下文中。

**图示变化**：`Core 0` 上保留正在运行的 `Block 0`（上下文 `0-127`，共享内存 `520 bytes @ 0x0`）；调度器将 **Block 1** 映射到 **Core 1**（红色高亮：上下文 `0-127`，共享内存 `520 bytes @ 0x0`）。

---

### Slide 48 · CUDA 核函数执行追踪（步骤 3b：将 Block 2 映射至 Core 0）

![Slide 48：步骤 3b——Block 2 映射至 Core 0](/assets/slides/05_cuda_programming/slide-48.jpg)

**运行一个 CUDA 核函数**（Running a CUDA Kernel）

- **`convolve` 核函数的资源需求**：每块 128 个线程、520 字节共享内存（原页正文写作 512 字节）。
- **步骤 3（续）**：调度器继续将线程块映射到可用的执行上下文中。

**图示变化**：调度器将 **Block 2** 映射到 **Core 0** 的剩余空闲资源中（红色高亮：上下文 `128-255`，共享内存 `520 bytes 0x520`）。此时 `Core 0` 并发驻留 2 个线程块（Block 0 与 Block 2），`Core 1` 驻留 1 个线程块（Block 1）。

---

### Slide 49 · CUDA 核函数执行追踪（步骤 3c：将 Block 3 映射至 Core 1 与共享内存瓶颈）

![Slide 49：步骤 3c——Block 3 映射至 Core 1，共享内存容量阻止第 3 个块驻留](/assets/slides/05_cuda_programming/slide-49.jpg)

**运行一个 CUDA 核函数**（Running a CUDA Kernel）

- **`convolve` 核函数的资源需求**：每块 128 个线程、520 字节共享内存（原页正文写作 512 字节）。
- **关键瓶颈说明**：**第三个线程块无法装入单个核心，因为共享内存空间不足**：$3 \times 520\text{ B} = 1560\text{ B} > 1.5\text{ KB}$（$1536\text{ B}$）。

**图示变化**：调度器将 **Block 3** 映射到 **Core 1**（红色高亮：上下文 `128-255`，共享内存 `520 bytes @ 0x520`）。此时每个核心均已驻留 2 个线程块（占用了 256 / 384 个线程上下文与 1040 B / 1.5 KB 共享内存）。尽管每个核心还剩 128 个空闲线程上下文，但剩余共享内存不足 520 B，因此单个核心最多只能同时驻留 2 个线程块——这生动展示了**片上资源木桶效应（Occupancy 受限）**。

---

### Slide 50 · CUDA 核函数执行追踪（步骤 4：Block 0 在 Core 0 上执行完毕）

![Slide 50：步骤 4——Block 0 在 Core 0 上执行完毕并释放资源](/assets/slides/05_cuda_programming/slide-50.jpg)

**运行一个 CUDA 核函数**（Running a CUDA Kernel）

- **`convolve` 核函数的资源需求**：每块 128 个线程、520 字节共享内存（原页正文写作 512 字节）。
- **步骤 4（Step 4）**：**线程块 0** 在 **Core 0** 上执行完成。

**图示变化**：`Core 0` 中原先属于 `Block 0` 的上下文 `0-127` 与共享内存槽位 `@ 0x0` 被清空释放，仅剩 `Block 2` 继续运行；`Core 1` 仍运行 `Block 1` 与 `Block 3`。

---

### Slide 51 · CUDA 核函数执行追踪（步骤 5：将 Block 4 调度至 Core 0）

![Slide 51：步骤 5——Block 4 调度至 Core 0 的空闲槽位](/assets/slides/05_cuda_programming/slide-51.jpg)

**运行一个 CUDA 核函数**（Running a CUDA Kernel）

- **`convolve` 核函数的资源需求**：每块 128 个线程、520 字节共享内存（原页正文写作 512 字节）。
- **步骤 5（Step 5）**：**线程块 4** 被调度到 **Core 0** 上运行（映射到执行上下文 `0-127`）。

**图示变化**：`Core 0` 立即复用刚刚释放的资源槽位装载 `Block 4`（红色高亮：上下文 `0-127`，共享内存 `520 bytes @ 0x0`），与 `Block 2` 并发驻留。

---

### Slide 52 · CUDA 核函数执行追踪（步骤 6：Block 2 在 Core 0 上执行完毕）

![Slide 52：步骤 6——Block 2 在 Core 0 上执行完毕并释放资源](/assets/slides/05_cuda_programming/slide-52.jpg)

**运行一个 CUDA 核函数**（Running a CUDA Kernel）

- **`convolve` 核函数的资源需求**：每块 128 个线程、520 字节共享内存（原页正文写作 512 字节）。
- **步骤 6（Step 6）**：**线程块 2** 在 **Core 0** 上执行完成。

**图示变化**：`Core 0` 释放 `Block 2` 占用的上下文 `128-255` 与共享内存槽位 `0x520`，仅保留 `Block 4`；`Core 1` 依然在运行 `Block 1` 与 `Block 3`（体现不同 SM 上各线程块异步独立完成）。

---

### Slide 53 · CUDA 核函数执行追踪（步骤 7：将 Block 5 调度至 Core 0）

![Slide 53：步骤 7——Block 5 调度至 Core 0，周而复始直至完成全部 1000 个块](/assets/slides/05_cuda_programming/slide-53.jpg)

**运行一个 CUDA 核函数**（Running a CUDA Kernel）

- **`convolve` 核函数的资源需求**：每块 128 个线程、520 字节共享内存（原页正文写作 512 字节）。
- **步骤 7（Step 7）**：**线程块 5** 被调度到 **Core 0** 上运行（映射到执行上下文 `128-255`）。

**图示变化**：`Core 0` 装载 `Block 5`（红色高亮：上下文 `128-255`，共享内存 `520 bytes 0x520`）。此后硬件调度器持续执行这一动态补位过程，直至 1000 个线程块全部运行完毕。

---

### Slide 54 · 什么是 Warp（线程束）？

![Slide 54：Warp（线程束）的定义与 32 宽 SIMD 映射](/assets/slides/05_cuda_programming/slide-54.jpg)

**什么是 Warp？**（What is a warp?）

- **Warp** 是 CUDA 在 **NVIDIA GPU 上的硬件实现细节**（而非语言层的抽象概念）；
- 在现代 NVIDIA GPU 上，同一个线程块内每 **32 个 CUDA 线程**组成一组，通过 **32 宽的 SIMD 执行方式**同时执行。

**右侧示意图解析**：在单个 SM 核心内，384 个线程上下文被按每 32 个一组划分为 12 个 Warp 上下文：

- `thread 0 ctx` ~ `thread 31 ctx` $\rightarrow$ **Warp 0 context**
- `thread 32 ctx` ~ `thread 63 ctx` $\rightarrow$ **Warp 1 context**
- ……
- `thread 352 ctx` ~ `thread 383 ctx` $\rightarrow$ **Warp 11 context**

每次调度由 `Fetch/Decode` 向 32 个黄色 SIMD ALU 广播同一条指令，作用于被选中 Warp 内的全部 32 个线程。

---

### Slide 55 · 回顾：NVIDIA GTX 980（2014）的单个 SM 结构

![Slide 55：NVIDIA GTX 980（Maxwell）单个 SM 资源回顾](/assets/slides/05_cuda_programming/slide-55.jpg)

**回顾：NVIDIA GTX 980（2014）上的单个 SM**（Recall: An SM on a NVIDIA GTX 980 (2014)）

- **SM 资源**（SM resource）：
  - 最大可映射 Warp 执行上下文数：**64**（$64 \times 32 = 2048$ 个 CUDA 线程；寄存器上下文总计 256 KB，对应图中左侧蓝色区域）；
  - 共享内存容量：**96 KB**（对应图中右下蓝色区域）；
  - 核心内配备 4 个 Warp Selector（各含 2 个 Fetch/Decode）、2 块 L1 Cache 与 4 组 32 宽 SIMD ALU（每 SM 共 128 个 ALU）。

---

### Slide 56 · NVIDIA GTX 980 整芯架构（16 个 SM）

![Slide 56：NVIDIA GTX 980 整芯 16 个 SM 架构图与算力参数](/assets/slides/05_cuda_programming/slide-56.jpg)

**NVIDIA GTX 980 包含 16 个 SM**（NVIDIA GTX 980 Contains 16 SMs）

**右侧整芯规格计算**：

- 主频：**1.1 GHz**（1.1 GHz clock）；
- 每颗芯片包含 **16 个 SMM 核心**（16 SMM cores per chip，图示为 $4 \times 4$ 阵列，每个核心含 96 KB 共享内存）；
- 算力规模：$16 \times 4\text{ warps} \times 32\text{ threads/warp} = 2048$ 个 SIMD 乘加 ALU；
  - 峰值单精度算力 $= 2048 \times 2\text{ FLOP/FMA} \times 1.1\text{ GHz} \approx \mathbf{4.6\text{ TFLOPs}}$；
- 整芯最多可同时交错驻留 $16 \times 64 = \mathbf{1024}$ **个 Warp**（即每颗芯片最多 **32,768 个 CUDA 线程**）。

**下方存储层次图示**：16 个 SM 共享一块 **2 MB 的 L2 缓存**（`L2 Cache (2 MB)`），经由 **256 位宽接口、224 GB/sec 带宽**（`224 GB/sec (256 bit interface)`）连接至片外 **GPU 显存（DDR5 DRAM）**。

---

### Slide 57 · 架构演进：从 GTX 980（2014）到 H100（2022）

![Slide 57：从 GTX 980 到 H100 的架构参数演进对比](/assets/slides/05_cuda_programming/slide-57.jpg)

**GTX 980（2014）$\rightarrow$ H100（2022）**

- **SM 的基本执行模型保持不变**（SMs remain the same）：
  - 时钟频率：1064 MHz $\rightarrow$ 1110 MHz（*注：基频量级基本持平，H100 Boost 频率更高*）；
  - 每 SM 最大映射 Warp 数：64 $\rightarrow$ 64；
  - 每 Warp 线程数：32 $\rightarrow$ 32。
- **片上存储、核心数与专用矩阵算力大幅跃升**：
  - 每 SMM 共享内存容量：96 KB $\rightarrow$ 168 KB（A100）$\rightarrow$ **256 KB**（H100）；
  - 流式多处理器数量：16 个 SM $\rightarrow$ **132 个 SM**；
  - 峰值计算性能：4.6 TFLOPs $\rightarrow$ **1000 TFLOPs**（主要得益于 **Tensor Core** 的引入与演进）。

---

### Slide 58 · 搭载 Tensor Core 的 H100 SM 微架构

![Slide 58：H100 SM 微架构图（红框高亮第 4 代 Tensor Core）](/assets/slides/05_cuda_programming/slide-58.jpg)

**搭载 Tensor Core 的 H100 架构**（H100 Architecture with Tensor Cores）

右侧详细展示单个 **H100 SM** 的内部微架构框图：

- **顶部**：全局共享的 `L1 Instruction Cache`；
- **中部四个对称处理子分区（Sub-partitions）**：每个子分区独立包含：
  - `L0 Instruction Cache`、1 个 `Warp Scheduler (32 thread/clk)`、1 个 `Dispatch Unit (32 thread/clk)`；
  - `Register File (16,384 x 32-bit)`（四个子分区合计 64K 个 32 位寄存器，即 256 KB）；
  - 标量/向量执行单元列：16 个 `INT32`、32 个 `FP32`、16 个 `FP64`、8 个 `LD/ST` 与 `SFU`；
  - **红色方框重点标出**：每个子分区内嵌 1 个巨大的绿色 **`TENSOR CORE 4th GENERATION`**（第 4 代张量核心，整个 SM 共 4 个）；
- **底部**：新增硬件异步数据搬运引擎 **`Tensor Memory Accelerator`**（TMA，张量内存加速器）、**`256 KB L1 Data Cache / Shared Memory`** 统一片上数据存储，以及 4 个纹理单元 `Tex`。

---

### Slide 59 · Tensor Core：SM 内的专用矩阵乘加单元

![Slide 59：Tensor Core 的 4x4 混合精度矩阵乘加示意图](/assets/slides/05_cuda_programming/slide-59.jpg)

**张量核心（Tensor Cores）**

- 集成在 SMM（流式多处理器）内部的专用**矩阵乘法单元**（Matrix multiplication unit in SMM）。

**下方矩阵运算示意图**：单条指令即可完成 $4 \times 4$ 小矩阵块（后续架构扩展至更大分块）的混合精度乘加（MMA）运算：

$$D = A \times B + C$$

- 输入矩阵 $A$（绿色 $4 \times 4$ 矩阵，$A_{0,0}$ 至 $A_{3,3}$）：**FP16**；
- 输入矩阵 $B$（紫色 $4 \times 4$ 矩阵，$B_{0,0}$ 至 $B_{3,3}$）：**FP16**；
- 累加矩阵 $C$（浅绿色 $4 \times 4$ 矩阵，$C_{0,0}$ 至 $C_{3,3}$）：**FP16 或 FP32**；
- 输出矩阵 $D$：**FP16 或 FP32**。

---

### Slide 60 · Tensor Core 在不同数值精度下的吞吐量跃升

![Slide 60：Pascal 与 Turing Tensor Core 在 FP16/INT8/INT4 下的矩阵乘加吞吐对比](/assets/slides/05_cuda_programming/slide-60.jpg)

**张量核心（Tensor Cores）**

图示通过三维计算体积直观对比了不同架构与数值精度下单个时钟周期内完成的矩阵乘加运算规模（自左至右）：

1. **`PASCAL`**（无 Tensor Core，以常规向量指令执行）：基准小立方体计算量；
2. **`TURING TENSOR CORES (FP16)`**：采用专用 Tensor Core 硬件阵列高效完成 FP16 矩阵乘加；
3. **`TURING TENSOR CORES (INT8)`**：在 INT8 低精度下，计算立方体高度翻倍（单周期吞吐量提升为 FP16 的 $2\times$）；
4. **`TURING TENSOR CORES (INT4)`**：在 INT4 极低精度下，计算立方体高度再次翻倍（单周期吞吐量提升为 FP16 的 $4\times$）。

这说明借助专用矩阵硬件与低精度量化，GPU 得以在相近硅片面积与功耗下实现数量级的 AI 算力跃升。

---

## 5. 案例研究一：CUDA 矩阵乘法优化（Slides 61–66）

### Slide 61 · 提纲回顾：进入矩阵乘法案例研究

![Slide 61：本讲提纲——案例研究 1：CUDA 矩阵乘法](/assets/slides/05_cuda_programming/slide-61.jpg)

**提纲**（Outline）

- CUDA 编程抽象（已完成）
- 现代 GPU 上的 CUDA 实现（已完成）
- **案例研究 1：CUDA 中的矩阵乘法**（Case Study 1: Matrix Multiplication in CUDA，当前章节）
- 案例研究 2：CUDA 中的并行归约（Case Study 2: Parallel Reduction in CUDA）

---

### Slide 62 · 矩阵乘法的朴素实现（Strawman Implementation）

![Slide 62：矩阵乘法朴素实现及访存复杂度分析](/assets/slides/05_cuda_programming/slide-62.jpg)

**矩阵乘法的朴素实现**（Strawman Implementation of Matmul）

- 计算 $C = A \times B$（$A, B, C$ 均为 $N \times N$ 方阵）；
- **每个线程负责计算输出矩阵中的一个元素**。

**主机端启动代码**：

```cuda
int N = 1024;
dim3 threadsPerBlock(32, 32, 1);
dim3 numBlocks(N/32, N/32, 1);

matmul<<<numBlocks, threadsPerBlock>>>(A, B, C);
```

**设备端核函数**：

```cuda
__global__ void mm(float A[N][N], float B[N][N], float C[N][N]) {
    int x = blockIdx.x * blockDim.x + threadIdx.x;
    int y = blockIdx.y * blockDim.y + threadIdx.y;

    float result = 0;
    for (int k = 0; k < N; ++k) {
        result += A[x][k] * B[k][y];
    }
    C[x][y] = result;
}
```

**右侧图示与全局内存访问量分析**：

- 图示表明：为了计算 $C$ 中的一个灰色元素，线程必须沿水平方向扫描读取 $A$ 的一整行（$N$ 个元素），并沿垂直方向扫描读取 $B$ 的一整列（$N$ 个元素）。
- 每个线程的全局内存访问次数：$2N$；
- 线程总数：$N^2$；
- **全局内存总访问次数（红色高亮）**：$\mathbf{2N^3}$。

> 该实现的算术强度极低（每次乘加运算几乎都需要从片外全局内存读取 2 个操作数），严重受限于显存带宽（Memory-bound）。

---

### Slide 63 · 优化 1：线程级寄存器分块（Register Tiling）

![Slide 63：优化 1——线程级寄存器分块（每线程计算 V×V 子矩阵）](/assets/slides/05_cuda_programming/slide-63.jpg)

**优化 1：线程级寄存器分块**（Optimization 1: Thread-Level Register Tiling）

- 计算 $C = A \times B$；
- **每个线程负责计算输出矩阵中的一个 $V \times V$ 子矩阵**（将累加结果与临时向量保存在高速线程私有寄存器中）。

**设备端伪代码实现**：

```cuda
__global__ void mm(float A[N][N], float B[N][N], float C[N][N]) {
    int ybase = blockIdx.y * blockDim.y + threadIdx.y;
    int xbase = blockIdx.x * blockDim.x + threadIdx.x;

    float c[V][V] = {0};
    float a[V], b[V];
    for (int k = 0; k < N; ++k) {
        // 每次外层迭代执行 2V 次加载（2V loads）
        a[:] = A[xbase*V : xbase*V + V, k];
        b[:] = B[k, ybase*V : ybase*V + V];
        // 执行 V^2 次乘加运算（V^2 multiply-add，外积更新）
        for (int y = 0; y < V; ++y) {
            for (int x = 0; x < V; ++x) {
                c[x][y] += a[x] * b[y];
            }
        }
    }
    C[xbase * V : xbase*V + V, ybase*V : ybase*V + V] = c[:];
}
```

**右侧图示与全局内存访问量分析**：

- 每次沿 $k$ 维度前进一步，线程仅从全局内存读取 $A$ 的一个长度为 $V$ 的列片段（$V$ 次访存）与 $B$ 的一个长度为 $V$ 的行片段（$V$ 次访存），合计 **$2V$ 次加载**，却利用它们在寄存器中做外积完成 **$V^2$ 次乘加**（数据复用率提升 $V$ 倍）。
- 每个线程的全局内存访问次数：$2NV$；
- 线程总数：$N^2 / V^2$；
- **全局内存总访问次数（红色高亮）**：$\mathbf{2N^3 / V}$。

---

### Slide 64 · 优化 2：线程块级共享内存分块（Shared Memory Tiling）

![Slide 64：优化 2——线程块级共享内存分块](/assets/slides/05_cuda_programming/slide-64.jpg)

**优化 2：线程块级共享内存分块**（Optimization 2: Block-Level Shared Memory Tiling）

- **每个线程块计算一个 $L \times L$ 子矩阵**；
- **块内每个线程计算其中的一个 $V \times V$ 子矩阵**，并在共享内存中高度复用加载进来的矩阵分块。

**右侧设备端核函数代码**：

```cuda
__global__ void mm(float A[N][N], float B[N][N], float C[N][N]) {
    __shared__ float sA[S][L], sB[S][L];
    float c[V][V] = {0};
    float a[V], b[V];
    int yblock = blockIdx.y;
    int xblock = blockIdx.x;

    for (int ko = 0; ko < N; ko += S) {
        __syncthreads();
        // 需要通过块内线程协作预取来实现（红色注释）
        sA[:, :] = A[k : k + S, yblock * L : yblock * L + L];
        sB[:, :] = B[k : k + S, xblock * L : xblock * L + L];
        __syncthreads();
        for (int ki = 0; ki < S; ++ki) {
            a[:] = sA[ki, threadIdx.y * V : threadIdx.y * V + V];
            b[:] = sA[ki, threadIdx.x * V : threadIdx.x * V + V]; // 注：原课件笔误写为 sA，语义上应为 sB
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

**左侧图示解析**：

- 在 $C$ 中，每个线程块负责一块 $L \times L$ 的子矩阵，内部被细分为多个 $V \times V$ 网格（标注 `Each thread compute VxV`）；
- 外层循环步长为 $S$：每轮迭代协作将 $A$ 中一块 $L \times S$ 的条带分块与 $B$ 中一块 $S \times L$ 的条带分块载入片上共享内存 `sA`、`sB`，块内所有线程同步后再从共享内存中反复读取完成这 $S$ 步的累加。
- *注*：原幻灯片伪代码中内层 `b[:]` 一行笔误写成了 `sA[ki, ...]`（正确应读自 `sB[ki, ...]`），且 `A` 按转置/切片示意写作 `A[k : k + S, ...]`（循环变量为 `ko`），重点在于表达两级分块的数据流结构。

---

### Slide 65 · 内存复用定量分析：双调节旋钮 $L$ 与 $V$

![Slide 65：两级分块的内存复用定量分析](/assets/slides/05_cuda_programming/slide-65.jpg)

**内存复用分析**（Analysis of Memory Reuse）

**红色核心结论：$L$ 与 $V$ 是两个独立的内存复用调节旋钮！**（L and V are the two reuse knobs!）

结合右侧共享内存分块代码，可以精确推导出两级存储层次各自的访存总量：

1. **全局内存（Global Memory）访问量——由线程块分块尺寸 $L$ 控制**：
   - 每个线程块的全局内存访问次数：$2NL$（沿 $N$ 维扫描，共载入 $A$ 的 $N \times L$ 条带与 $B$ 的 $N \times L$ 条带）；
   - 线程块总数：$N^2 / L^2$；
   - **全局内存总访问次数（红色高亮）**：$\mathbf{2N^3 / L}$。
2. **共享内存（Shared Memory）访问量——由线程寄存器分块尺寸 $V$ 控制**：
   - 每个线程的共享内存访问次数：$2VN$；
   - 线程总数：$N^2 / V^2$；
   - **共享内存总访问次数（红色高亮）**：$\mathbf{2N^3 / V}$。

> 增大 $L$ 可以成比例降低昂贵的片外全局内存流量（受限于 SM 的共享内存容量）；增大 $V$ 可以成比例降低片上共享内存带宽压力（受限于每线程可用的寄存器数量）。现代高性能 GEMM 库（如 cuBLAS、CUTLASS）正是在硬件资源上限内精细协同调优 $(L, V, S)$ 参数。

---

### Slide 66 · 协作数据预取（Cooperative Fetching）

![Slide 66：线程块内协作数据预取实现](/assets/slides/05_cuda_programming/slide-66.jpg)

**协作数据预取**（Cooperative Fetching）

为了把上一页概念性的分块赋值语句：

```cuda
sA[:, :] = A[k : k + S, yblock * L : yblock * L + L];
```

真正落实为可执行的 CUDA 线程代码，需要让线程块内的所有线程共同分担这一块 $S \times L$ 数据的搬运工作（蓝色向下箭头指向具体实现）：

```cuda
int nthreads = blockDim.y * blockDim.x;
int tid = threadIdx.y * blockDim.x + threadIdx.x;

for (int j = 0; j < L * S / nthreads; ++j) {
    int y = (j * nthreads + tid) / L;
    int x = (j * nthreads + tid) % L;
    s[y, x] = A[k + y, yblock * L + x];
}
```

**右侧核心思想**（Key idea）：

- **每个线程负责抓取该分块中的一小片（slice）**（Every thread fetches a slice of a tile）；
- **实现整个线程块范围内的共享复用**（Block-wide reuse），并且由于相邻线程（连续的 `tid`）访问同一行内连续的列下标 `x`，天然实现了高效的合并内存访问。

---

## 6. 案例研究二：CUDA 并行归约与底层优化（Slides 67–83）

### Slide 67 · 提纲回顾：进入并行归约案例研究

![Slide 67：本讲提纲——案例研究 2：CUDA 并行归约](/assets/slides/05_cuda_programming/slide-67.jpg)

**提纲**（Outline）

- CUDA 编程抽象（已完成）
- 现代 GPU 上的 CUDA 实现（已完成）
- 案例研究 1：CUDA 中的矩阵乘法（已完成）
- **案例研究 2：CUDA 中的并行归约**（Case Study 2: Parallel Reduction in CUDA，当前章节）

---

### Slide 68 · 并行归约（Parallel Reduction）简介与树形归约

![Slide 68：并行归约的二叉树归约示意图](/assets/slides/05_cuda_programming/slide-68.jpg)

**并行归约**（Parallel Reduction）

- 是众多机器学习系统（MLSys）算子中常见且极其重要的基础原语，例如归一化（normalization）、`softmax` 等；
- 采用**基于树形结构（tree-based）的方法**在每个线程块内部对元素进行逐层归约。

**下方二叉树归约示例解析**：对 8 个叶节点元素 `[3, 1, 7, 0, 4, 1, 6, 3]` 执行并行求和归约（仅需 $\log_2 8 = 3$ 步）：

- 第 1 层两两相加：$3+1=4$、$7+0=7$、$4+1=5$、$6+3=9$；
- 第 2 层两两相加：$4+7=11$、$5+9=14$；
- 第 3 层最终汇聚：$11+14=\mathbf{25}$。

---

### Slide 69 · 在 CUDA 中实现并行归约的核心挑战

![Slide 69：CUDA 大规模数组并行归约的跨块通信挑战](/assets/slides/05_cuda_programming/slide-69.jpg)

**CUDA 中实现并行归约的挑战**（Challenges of Parallel Reduction in CUDA）

- **任务目标**：对于一个包含 $n$ 个元素的大型数组，计算所有元素之和：

$$\sum_{i=1}^{n} A[i]$$

- **为了获得高 GPU 利用率**：
  - 必须使用**多个线程块**（因为单个线程块只能被分配到一个 SM 上执行）；
  - 每个线程块各自负责归约原数组中的一部分数据；
- **核心难题**：**如何在不同线程块之间传递并汇总各自产生的部分归约结果？**（How to communicate partial results between thread blocks?）

下方保留 8 元素树形归约示意图作为单块归约的示意。

---

### Slide 70 · 关键约束：CUDA 缺乏全局同步及其核函数分解方案

![Slide 70：CUDA 为何不提供全局同步及多核函数分解方案](/assets/slides/05_cuda_programming/slide-70.jpg)

**问题：CUDA 不提供全局同步**（Problem: CUDA has no Global Synchronization）

回顾 CUDA 的核心假设：线程块可以以任意顺序执行，**不能在线程块之间进行同步**。

**为什么？（Why?）**

- 对于拥有大量 SM 的 GPU，在硬件层面构建全局同步机制的成本极其高昂；
- 一旦启动的线程块总数大于 `SM 数量 × 单 SM 最大驻留块数`，跨块同步就会导致**死锁**（Potential deadlock：正在等待的驻留块不退出，被等待的未调度块永远无法上核运行）。

**解决方案：将计算分解为多个核函数调用**（Solution: decompose into multiple kernels）：

- **核函数启动边界天然充当一次全局同步屏障**（Kernel launch serves as a global synchronization）；
- 核函数启动本身的软硬件开销非常低（very low hardware/software overhead）。

---

### Slide 71 · 解决方案：多级核函数分解（Kernel Decomposition）

![Slide 71：通过多级核函数调用实现跨块并行归约](/assets/slides/05_cuda_programming/slide-71.jpg)

**解决方案：核函数分解**（Solution: Kernel Decomposition）

- 通过将大规模归约计算分解为**多次连续的核函数调用**，自然规避对核内全局同步的需求；
- **所有层级执行的核函数代码完全相同**（Code for all levels is the same）。

**下方两级归约示意图解析**：

- **第 0 层（绿色背景，Level 0: 8 blocks）**：启动 8 个线程块并行执行归约核函数，每个块各自将 8 个输入元素树形归约为 1 个部分和，写回全局内存输出数组；
- **第 1 层（浅蓝色背景，Level 1: 1 block）**：上一轮核函数全部结束后，再启动 1 个线程块调用**同一个**归约核函数，读取上一层产出的 8 个部分和（虚线汇聚箭头），最终归约得到全局总和。

---

### Slide 72 · 版本一：交错寻址（Interleaved Addressing）执行过程图解

![Slide 72：版本一交错寻址的 4 步归约执行过程](/assets/slides/05_cuda_programming/slide-72.jpg)

**版本一：交错寻址**（Version 1: Interleaved Addressing）

图示详细追踪了共享内存中 16 个整数元素 `[10, 1, 8, -1, 0, -2, 3, 5, -2, -3, 2, 7, 0, 11, 0, 2]` 在 4 轮归约中的数值变化与活跃线程分布：

- **第 1 步（Step 1，步长 Stride 1）**：活跃线程 ID 为 `0, 2, 4, 6, 8, 10, 12, 14`（所有偶数号线程），各自将右侧相邻元素加到自身位置，数组更新为 `[11, 1, 7, -1, -2, -2, 8, 5, -5, -3, 9, 7, 11, 11, 2, 2]`；
- **第 2 步（Step 2，步长 Stride 2）**：活跃线程 ID 为 `0, 4, 8, 12`，各自累加偏移 `+2` 位置的元素，数组更新为 `[18, 1, 7, -1, 6, -2, 8, 5, 4, -3, 9, 7, 13, 11, 2, 2]`；
- **第 3 步（Step 3，步长 Stride 4）**：活跃线程 ID 为 `0, 8`，各自累加偏移 `+4` 位置的元素，数组更新为 `[24, 1, 7, -1, 6, -2, 8, 5, 17, -3, 9, 7, 13, 11, 2, 2]`；
- **第 4 步（Step 4，步长 Stride 8）**：仅线程 `0` 活跃，计算 $24 + 17 = 41$，最终数组首元素 `Values[0]` 等于总和 **41**。

---

### Slide 73 · 版本一：交错寻址 CUDA 实现与思考题

![Slide 73：版本一交错寻址 CUDA 代码与两个核心问题](/assets/slides/05_cuda_programming/slide-73.jpg)

**版本一：交错寻址**（Version 1: Interleaved Addressing）

```cuda
__global__ void reduce0(int *g_idata, int *g_odata) {
    extern __shared__ int sdata[];

    // 每个线程从全局内存加载一个元素到共享内存
    unsigned int tid = threadIdx.x;
    unsigned int i = blockIdx.x * blockDim.x + threadIdx.x;
    sdata[tid] = g_idata[i];
    __syncthreads(); // [红框标注 1]

    // 在共享内存中执行归约
    for (unsigned int s = 1; s < blockDim.x; s *= 2) {
        if (tid % (2 * s) == 0) {
            sdata[tid] += sdata[tid + s];
        }
        __syncthreads(); // [红框标注 2]
    }

    // 将本线程块的归约结果写回全局内存
    if (tid == 0) g_odata[blockIdx.x] = sdata[0];
}
```

**右侧两个红色思考题**：

1. **为什么我们需要这两处 `__syncthreads()`？**（Why we need the two `__syncthreads`?）
   - 第一处屏障保证所有线程都已完成 `g_idata[i]` 向 `sdata[tid]` 的加载，避免某些线程在邻居尚未写入时就读取旧值；
   - 第二处屏障位于循环体内，保证本轮步长 `s` 的所有加法写入对下一轮步长 `2*s` 全部可见，防止数据竞争（race condition）。
2. **为什么这段代码运行得很慢？**（Why this is slow?）——下一页立即揭晓核心症结。

---

### Slide 74 · 版本一的性能瓶颈：严重的 Warp 分支发散

![Slide 74：版本一的核心问题——高度发散的 Warp](/assets/slides/05_cuda_programming/slide-74.jpg)

**版本一：交错寻址**（Version 1: Interleaved Addressing）

本页用醒目的红色方框圈出了 `reduce0` 中的整个 `for` 归约循环：

```cuda
for (unsigned int s = 1; s < blockDim.x; s *= 2) {
    if (tid % (2 * s) == 0) {
        sdata[tid] += sdata[tid + s];
    }
    __syncthreads();
}
```

**右侧红线诊断结论**：

- **核心问题：高度发散的 Warp**（Problem: highly divergent warps）！此外，模运算 `%` 在 GPU 上本身的指令开销也相当高。

---

### Slide 75 · 版本一的 Warp 发散模式逐轮分析

![Slide 75：版本一中前 16 个线程在 s=1, 2, 4 时的 T/F 发散分布](/assets/slides/05_cuda_programming/slide-75.jpg)

**版本一：发散的 Warp**（Version 1: Divergent Warps）

针对判断条件 `if (tid % (2*s) == 0)`，图示以线程 `0` 至 `15`（绿色 `T` 表示执行加法，橙色 `F` 表示被掩码屏蔽）直观展示各轮的活跃线程分布：

| 步长 $s$ | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`s=1`** | **T** | F | **T** | F | **T** | F | **T** | F | **T** | F | **T** | F | **T** | F | **T** | F |
| **`s=2`** | **T** | F | F | F | **T** | F | F | F | **T** | F | F | F | **T** | F | F | F |
| **`s=4`** | **T** | F | F | F | F | F | F | F | **T** | F | F | F | F | F | F | F |

由于活跃线程稀疏地散布在所有线程编号之中，**几乎每一个 Warp 内部同时混合了 `T` 与 `F` 线程**，导致所有 Warp 都不得不继续占用执行资源却只能发挥极低的有效 SIMD 利用率。

---

### Slide 76 · 版本二：步长索引与无发散 Warp 优化

![Slide 76：版本二——用步长索引与无发散分支替代发散分支](/assets/slides/05_cuda_programming/slide-76.jpg)

**版本二：步长索引与无发散 Warp**（Version 2: Strided Index and Non-divergent warp）

**核心重构**：用**步长索引与无发散分支**替换原有的发散模运算分支（Replace divergent branch with strided index and non-divergent branch）：

**原始版本（Original Version）**：

```cuda
for (unsigned int s = 1; s < blockDim.x; s *= 2) {
    if (tid % (2 * s) == 0) {
        sdata[tid] += sdata[tid + s];
    }
    __syncthreads();
}
```

$\Downarrow$

**优化版本（Optimized Version）**：

```cuda
for (unsigned int s = 1; s < blockDim.x; s *= 2) {
    int index = 2 * s * threadIdx.x;
    if (index < blockDim.x) {
        sdata[index] += sdata[index + s];
    }
    __syncthreads();
}
```

**右侧核心机制说明**：

- 由前排连续的线程各自计算自己负责的数组槽位 `index`，编号靠后的线程条件判断全部求值为假（`false`）$\rightarrow$ **形成连续紧凑的工作分布**（Consecutive work），既消除了昂贵的 `%` 取模运算，又让整批高编号 Warp 得以整体空闲退出而无发散。

---

### Slide 77 · 版本二的活跃线程分布与 Warp 调度收益

![Slide 77：版本二中活跃线程集中在前排连续区间的分布图](/assets/slides/05_cuda_programming/slide-77.jpg)

**版本二：步长索引与无发散 Warp**（Version 2: Strided Index and Non-divergent warp）

针对 `int index = 2 * s * threadIdx.x; if (index < blockDim.x)`，图示展示线程 `0` 至 `15` 在不同步长下的 `T/F` 分布：

| 步长 $s$ | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`s=1`** | **T** | **T** | **T** | **T** | **T** | **T** | **T** | **T** | F | F | F | F | F | F | F | F |
| **`s=2`** | **T** | **T** | **T** | **T** | F | F | F | F | F | F | F | F | F | F | F | F |
| **`s=4`** | **T** | **T** | F | F | F | F | F | F | F | F | F | F | F | F | F | F |

**右侧红色提示：请记住 Warp 调度机制！（Remember: Warp scheduling!）**

在一个拥有大量线程的线程块（例如 256 或 512 线程）中，前一半 Warp 内的所有 32 个线程全为 `T`（完全一致执行），后一半 Warp 内的所有 32 个线程全为 `F`（直接跳过整条分支、不消耗计算发射周期），仅在活跃线程总数小于 32 的最后几轮才会出现单个 Warp 内的发散。

> 不过，这一版本依然潜藏着**共享内存 Bank 冲突**的新问题——接下来两页先铺垫 GPU 访存的两大核心概念。

---

### Slide 78 · 合并内存访问（Coalesced Memory Access）

![Slide 78：合并内存访问与非合并内存访问示意图对比](/assets/slides/05_cuda_programming/slide-78.jpg)

**合并内存访问**（Coalesced Memory Access）

- 多个 GPU 线程同时访问**连续**（consecutive）的内存地址；
- 能够最大化 GPU 显存带宽利用率（Maximize GPU memory usage）。

**下方左右访存模式对比图解析**（内存中连续存放 12 个元素 `1`–`12`，4 个线程 `t1, t2, t3, t4` 分三次加载）：

- **左侧：合并访问（最优带宽利用 / coalesced access (optimal usage)）**
  - `first load`（黄）：`t1→1, t2→2, t3→3, t4→4`；
  - `second load`（橙）：`t1→5, t2→6, t3→7, t4→8`；
  - `third load`（蓝）：`t1→9, t2→10, t3→11, t4→12`。
  - 每次访存都精准命中一段对齐连续的缓存行/内存事务，无浪费。
- **右侧：非合并访问（次优带宽利用 / Non-coalesced access (suboptimal usage)）**
  - `first load`（黄）：`t1→1, t2→3, t3→2, t4→5`（错位且跨区）；
  - `second load`（橙）：`t1→4, t2→6, t3→9, t4→8`；
  - `third load`（蓝）：`t1→7, t2→10, t3→12, t4→11`。
  - 线程访问地址分散且跨越多个内存段，迫使硬件拆分出多次多余的显存事务，大幅拉低有效带宽。

---

### Slide 79 · 共享内存存储体冲突（Shared Memory Bank Conflicts）

![Slide 79：共享内存 Bank 冲突与无冲突访问对比图](/assets/slides/05_cuda_programming/slide-79.jpg)

**共享内存存储体冲突**（Shared Memory Bank Conflicts）

为了提供极高的片上带宽，共享内存被划分为多个可同时独立服务的**存储体**（Bank，现代 NVIDIA GPU 上通常为 32 个 Bank，按 32 位字交错映射；本页以 8 个 Bank `B0`–`B7` 简化演示）：

- 一个 Warp 的共享内存访问**只有当各通道命中的是互不相同的 Bank 时**，才能在 **1 个时钟周期**内完成；
- 当两个线程通道访问**同一个 Bank 中的不同字**（words）时 $\rightarrow$ 发生 **Bank 冲突**（bank conflict）$\rightarrow$ 访存请求被迫**串行化**。

**下方左右 8-Bank 对比图解析**：

- **左侧：发生冲突（Conflict）**——线程通道 `t0`–`t7` 以步长 2 访问字 `0, 2, 4, 6, 8, 10, 12, 14`：
  - `B0`：`t0`、`t4`（冲突，标红）；`B1`：空闲（`—`）；
  - `B2`：`t1`、`t5`（冲突，标红）；`B3`：空闲（`—`）；
  - `B4`：`t2`、`t6`（冲突，标红）；`B5`：空闲（`—`）；
  - `B6`：`t3`、`t7`（冲突，标红）；`B7`：空闲（`—`）。
  - **结论**：4 个 Bank 各自需要服务 2 个线程通道 $\rightarrow$ **2 路冲突，耗时 2 个周期**；另一半 Bank 处于空闲 $\rightarrow$ **有效带宽减半**（Half bandwidth）。
- **右侧：无冲突（No Conflict）**——线程通道 `t0`–`t7` 连续访问字 `0, 1, 2, 3, 4, 5, 6, 7`：
  - `B0`–`B7` 分别恰好服务 `t0`–`t7`（全部标绿）。
  - **结论**：每个 Bank 仅服务 1 个线程通道 $\rightarrow$ **无冲突，1 个周期完成，获得 100% 满载带宽**（Full bandwidth）。

---

### Slide 80 · 再审视版本一（交错寻址）：次优访存模式

![Slide 80：交错寻址存在次优内存访问与 Bank 冲突](/assets/slides/05_cuda_programming/slide-80.jpg)

**版本一：交错寻址**（Version 1: Interleaved Addressing）

再次回顾 16 元素共享内存数组 `[10, 1, 8, -1, 0, -2, 3, 5, -2, -3, 2, 7, 0, 11, 0, 2]` 的交错寻址归约图：

- 在这种交错寻址（以及 Slide 76 的步长索引 `index = 2 * s * threadIdx.x`）下，相邻活跃线程访问的共享内存地址步长为 $2s$（依次为 2、4、8、16……），全是 2 的幂次；
- 这会直接触发越来越严重的 2 路、4 路、8 路乃至 32 路共享内存 Bank 冲突！

**底部橙色哭脸标注**：**次优的内存访问模式**（Suboptimal memory accesses）。

---

### Slide 81 · 版本二改进：顺序寻址（Sequential Addressing）图解

![Slide 81：顺序寻址的 4 步归约图解——完全无冲突合并访问](/assets/slides/05_cuda_programming/slide-81.jpg)

**版本二：顺序寻址**（Version 2: Sequential Addressing）

图示采用**从大步长递减至 1** 的顺序寻址策略，追踪同一组 16 个共享内存元素 `[10, 1, 8, -1, 0, -2, 3, 5, -2, -3, 2, 7, 0, 11, 0, 2]` 的归约过程：

- **第 1 步（Step 1，步长 Stride 8）**：活跃线程 ID 为连续的 `0, 1, 2, 3, 4, 5, 6, 7`，各自将后半段偏移 `+8` 的对应元素加到自身位置（$10+(-2)=8$、$1+(-3)=-2$、$8+2=10$、$-1+7=6$、$0+0=0$、$-2+11=9$、$3+0=3$、$5+2=7$），前 8 个元素更新为 `[8, -2, 10, 6, 0, 9, 3, 7]`；
- **第 2 步（Step 2，步长 Stride 4）**：活跃线程 ID 为连续的 `0, 1, 2, 3`，各自累加偏移 `+4` 位置元素，前 4 个元素更新为 `[8, 7, 13, 13]`；
- **第 3 步（Step 3，步长 Stride 2）**：活跃线程 ID 为连续的 `0, 1`，各自累加偏移 `+2` 位置元素，前 2 个元素更新为 `[21, 20]`；
- **第 4 步（Step 4，步长 Stride 1）**：线程 `0` 计算 $21 + 20 = \mathbf{41}$，得到最终总和。

**底部绿色笑脸标注**：**完全合并（且无 Bank 冲突）的内存访问**（Fully coalesced memory access）——每一轮中连续的线程都读取连续的共享内存字 `threadIdx.x` 与 `threadIdx.x + s`，彻底消除了共享内存 Bank 冲突，同时保持了无发散的紧凑 Warp 执行！

---

### Slide 82 · 版本二改进：顺序寻址代码重构

![Slide 82：将步长索引重构为逆序循环加 threadIdx.x 直接寻址](/assets/slides/05_cuda_programming/slide-82.jpg)

**版本二：顺序寻址**（Version 2: Sequential Addressing）

**核心重构**：用**步长递减的逆序循环**与**基于 `threadIdx.x` 的直接连续索引**替代原有的步长索引（Replace strided index with reversed loop and threadId-based index）：

**重构前（带步长索引，存在 Bank 冲突）**：

```cuda
for (unsigned int s = 1; s < blockDim.x; s *= 2) {
    int index = 2 * s * threadIdx.x;
    if (index < blockDim.x) {
        sdata[index] += sdata[index + s];
    }
    __syncthreads();
}
```

$\Downarrow$

**重构后（顺序寻址：无 Warp 发散 + 无 Bank 冲突）**：

```cuda
for (unsigned int s = blockDim.x / 2; s > 0; s /= 2) {
    if (threadIdx.x < s) {
        sdata[threadIdx.x] += sdata[threadIdx.x + s];
    }
    __syncthreads();
}
```

> *注*：原幻灯片左下角标签因复制模板仍误印为 "Original Version"，其实际对应右侧箭头所示的**顺序寻址优化版本**。

---

### Slide 83 · 本讲总结（Recap）

![Slide 83：本讲核心要点总结](/assets/slides/05_cuda_programming/slide-83.jpg)

**回顾与总结**（Recap）

- **CUDA 编程模型与 GPU 体系结构**（CUDA programming and GPU architecture）；
- **GPU 性能优化关键技术**（GPU optimization techniques）：
  - **一致执行的 Warp**（Coherence warps，减少分支发散）；
  - **合并内存访问**（Coalesced memory access，最大化显存事务利用率）；
  - **消除共享内存存储体冲突**（Shared memory bank conflict）；
  - **Warp 级优化**（Warp level optimizations）；
  - **张量核心**（Tensor core，利用专用矩阵乘加硬件实现数量级加速）。
