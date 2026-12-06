在 [Lecture 03](../03_basicarch/) 与 [Lecture 04](../04_progmodels/) 中，我们分别剖析了多核、SIMD 向量化、硬件多线程（SMT）三大底层加速武器，以及“编程抽象与软硬件实现解耦”的系统方法论。本讲（Lecture 05）将这两条主线汇入现代算力的核心引擎——**GPU 微架构与 CUDA 编程模型**。现代 GPU 的性能飞跃并非依靠更高的单核主频，而是源于**彻底重写硅片面积的分配哲学**：舍弃 CPU 用于压缩单线程延迟的大容量多级缓存、复杂乱序重排序缓冲区（ROB）与深度分支预测器，将绝大多数晶体管倾注于**高密度 SIMD/SIMT 算术阵列、海量片上寄存器堆（实现零周期硬件上下文切换）以及极高带宽的 HBM 显存子系统**。

<div class="callout" markdown="1">

**本讲在全课程体系中的定位（Learning Map）**

- **上承 [Lecture 03](../03_basicarch/) 与 [Lecture 04](../04_progmodels/)**：GPU 把“多核复制 + 宽 SIMD + 细粒度硬件多线程”推向硅片物理极限；CUDA 则以**低抽象距离**（Low Abstraction Distance）的混合数据并行模型，向程序员精确暴露硬件三级并行与三级存储边界。
- **下启 [Lecture 06](../06_progbasics/)、[Lecture 08](../08_progperf2/) 与 [Lecture 20C](../20_specialization_csd/)**：本讲的分块矩阵乘法（GEMM）与并行归约（Reduction）实战，直接贯穿后续的并行分解四步法、局部性与通信量化分析，以及 Tensor Core 等领域专用硬件（DSA）演进。
- **核心学习目标**：建立从 CUDA 源码到物理芯片的透明映射能力——能一眼定位任意核函数在 **Warp 分支发散**、**SM 四重占用率边界**、**全局 32B 扇区合并**与**共享内存 32-Bank 冲突**上的精确瓶颈，并用数学模型定量预测优化收益。

</div>

---

## 一、核心脉络与第一性原理：从图形渲染管线到低抽象距离的 SIMT

### 1.1 硅片面积分配哲学：延迟导向 vs. 吞吐量导向

CPU 与 GPU 本质上是针对不同目标函数优化的两类处理器：
- **CPU（延迟导向，Latency-Oriented）**：目标是让**单条串行指令流**以最短时间完成。芯片将超过一半的晶体管用于深流水线乱序执行（OoO）、分支预测、硬件预取与数十 MB 的多级缓存，以躲避单次约 $60\text{–}100\text{ ns}$ 的主存延迟；操作系统级线程切换需保存上下文并陷入内核，耗时微秒级（数千周期）。
- **GPU（吞吐量导向，Throughput-Oriented）**：放弃单线程极致速度，转而最大化**单位时间、单位面积、单位功耗下完成的聚合算术吞吐量**。单颗 GPU 核心（SM）的标量单线程执行并不快，但它将海量片上寄存器静态分配给多达 **64 个常驻 Warp（2048 个线程）**。当某个 Warp 因访问片外 HBM 显存（延迟高达 $300\text{–}600$ 周期）而停顿时，硬件 Warp 调度器无需保存任何状态，直接以 **0 周期切换开销**切往另一个就绪 Warp 发射指令，用规模化的线程级并行（TLP）把长访存延迟彻底隐藏在后台。

### 1.2 从可编程渲染管线到 CUDA 的诞生

GPU 最初的使命是 3D 实时渲染：给定场景中的 3D 三角网格、材质、光照与相机参数，计算每个三角形对图像中数百万像素颜色的贡献。随着材质与光照需求日益多样化，图形硬件开放了**可编程着色语言**（如 GLSL）：程序员只需编写作用于单个顶点或单个片元的微型核函数（Shader），渲染管线便自动将其并行映射到数以百万计的输入流元素上。

![Slide 4 图形着色语言与可编程渲染管线：顶点处理（Vertex Processing）与片元处理（Fragment Processing）阶段将用户编写的微型核函数并行映射到大规模顶点流与片元流上，这正是现代 GPU 数据并行编程模型的架构源头](/assets/images/05_cuda_programming_s04.png)

2001–2003 年间，系统研究者敏锐意识到这种“把同一段短程序批量映射到海量独立数据元素上”的管线，本质上就是 90 年代超级计算机梦寐以求的**数据并行计算引擎**。早期科学计算先驱（如耦合映像格子仿真 Harris '02、GPU 光线追踪 Purcell '02、稀疏矩阵求解 Bolz '03）甚至通过一种巧妙的“图形 Hack”开展通用计算（GPGPU）：将 OpenGL 输出帧缓冲设为目标数组维度（如 $512 \times 512$），再渲染 2 个恰好铺满全屏的三角形，迫使硬件在每个像素点执行一次片元着色器，把纹理贴图当成只读输入数组、把像素颜色当成计算输出！

这种借壳图形 API 的方式极度晦涩且缺乏通用内存读写能力。2007 年，NVIDIA 随 Tesla 架构推出 **CUDA**，彻底剥离了图形外壳，以类 C/C++ 语言直接暴露通用数据并行抽象。CUDA 成功的核心设计原则在于**低抽象距离**（Low Abstraction Distance）：它既屏蔽了不同型号 GPU 核心数量差异以保障跨代可移植性，又没有过度抽象而遮蔽 Warp、Shared Memory、屏障与访存合并等关键性能边界。

### 1.3 十年架构演进：GTX 980 → A100 → H100 与 Tensor Core 跃迁

对照讲义中 NVIDIA 三代代表性 GPU 的核心微架构参数，可以清晰看透过去十年 GPU 性能狂飙的真实物理杠杆：

| 硬件微架构指标 | GTX 980 (Maxwell, 2014) | A100 (Ampere, 2020) | H100 SXM (Hopper, 2022) | 十年演进规律 |
| :--- | :--- | :--- | :--- | :--- |
| 核心主频（Clock） | ~1.06–1.13 GHz | ~1.41 GHz | ~1.11–1.83 GHz（讲义基准 ~1.11 GHz） | **主频近乎停滞**（功耗墙限制） |
| Warp 宽度（SIMD 通道数） | 32 线程 | 32 线程 | 32 线程 | **完全不变**（ABI 与编程基石） |
| 单 SM 最大常驻 Warp 数 $W_{\max}$ | 64（2048 线程） | 64（2048 线程） | 64（2048 线程） | **高度稳定** |
| 单 SM 32-bit 寄存器堆 $R_{\max}$ | 65,536（256 KB） | 65,536（256 KB） | 65,536（256 KB） | **高度稳定** |
| 单 SM 共享内存 / 统一 SRAM | 96 KB 共享内存 | 164 KB（192 KB 统一 SRAM） | 228 KB（256 KB 统一 SRAM） | **稳步扩容 $2.4\times$**，支撑更大分块 |
| 全芯片 SM 数量 | 16 SM | 108 SM | 132 SM | **规模横向扩张 $8.25\times$** |
| 显存带宽 | 224 GB/s (GDDR5) | 2.0 TB/s (HBM2e) | 3.35 TB/s (HBM3) | **HBM 堆叠拉升 $15\times$** |
| 峰值算力（Peak Compute） | 4.6 TFLOP/s (FP32) | 312 TFLOP/s (FP16 TC) | ~1000 TFLOP/s (FP16/BF16 TC) | **暴涨超 $200\times$，主力功臣是 Tensor Core** |

<div class="callout takeaway" markdown="1">

**核心架构洞见：从标量 FMA 到矩阵原语（Tensor Core）**

从 GTX 980 的 $4.6\text{ TFLOP/s}$ 跃升至 H100 的近 $1000\text{ TFLOP/s}$，仅靠 SM 数量扩张（$8.25\times$）远不足以解释超过 $200\times$ 的算力暴涨。决定性的杠杆是 **Tensor Core**（张量核心）：传统 SIMT 标量流水线每发射一条 `FFMA` 指令仅完成 32 次标量乘加（$64\text{ FLOPs}$），却要消耗取指、译码与 3 个寄存器堆读端口；而 Tensor Core 在每个 SM 子区内嵌入专用矩阵乘加（MMA）电路，单条 Warp 级或 Warpgroup 级矩阵指令（如 `mma` / `wgmma`）即可直接计算 $D = A \times B + C$ 矩阵块，将指令前端与寄存器带宽开销摊薄到 $O(k^3)$ 次低精度乘加运算上——这正是 [Lecture 20C](../20_specialization_csd/) 硬件专用化思想在通用 GPU 内部的最强落地。

</div>

---

## 二、CUDA 编程抽象与 SM 硬件微架构映射

写好 CUDA 程序的第一步，是在大脑中建立一张严丝合缝的双向映射图：将软件可见的 **`Grid → Thread Block → Thread`** 精准落位到物理硅片的 **`GPU → SM → Warp → SIMD Lane`** 上。

### 2.1 NVIDIA SM 微架构与三级并行映射

现代 NVIDIA GPU（Maxwell / Volta / Ampere / Hopper 世代）的每一颗 **流式多处理器**（Streaming Multiprocessor，SM）内部均对称划分为 **4 个处理子区**（Processing Blocks / Sub-partitions），每个子区独占一套 Warp 调度器、64 KB 寄存器堆与算术流水线，四个子区通过高速交叉开关共享同一片 L1 / 共享内存统一 SRAM：

```text
+======================================================================================+
|                    NVIDIA Streaming Multiprocessor (SM) 微架构全景                     |
+======================================================================================+
|                           L1 Instruction Cache (指令缓存)                             |
+------------------------------------------+-------------------------------------------+
|   Sub-partition 0 (Warp Scheduler 0)     |   Sub-partition 1 (Warp Scheduler 1)      |
|  +------------------------------------+  |  +-------------------------------------+  |
|  | Warp Scheduler + Dispatch Unit     |  |  | Warp Scheduler + Dispatch Unit      |  |
|  | (每周期从驻留 <=16 Warp 中择优发射)  |  |  | (每周期从驻留 <=16 Warp 中择优发射)   |  |
|  +------------------------------------+  |  +-------------------------------------+  |
|  | Register File: 16K x 32-bit (64KB) |  |  | Register File: 16K x 32-bit (64KB)  |  |
|  +------------------------------------+  |  +-------------------------------------+  |
|  | FP32 / INT32 / FP64 / Tensor Core  |  |  | FP32 / INT32 / FP64 / Tensor Core   |  |
|  | LD/ST Units (访存) + SFU (超越函数) |  |  | LD/ST Units (访存) + SFU (超越函数)  |  |
|  +------------------------------------+  |  +-------------------------------------+  |
+------------------------------------------+-------------------------------------------+
|   Sub-partition 2 (Warp Scheduler 2)     |   Sub-partition 3 (Warp Scheduler 3)      |
|  [对称结构：Warp Scheduler + 64KB 寄存器堆 + FP32/INT32/Tensor/LDST/SFU 执行阵列]      |
+------------------------------------------+-------------------------------------------+
|               32-Bank Crossbar Interconnect (片上高速交叉开关)                         |
+--------------------------------------------------------------------------------------+
|  Unified L1 Data Cache / Shared Memory SRAM (96KB~256KB 可配置切分, 32 个 4B Bank)    |
+==========================================+===========================================+
                                           | (经片上互连网络)
                                           v
                        [ 全芯片共享 L2 Cache (40 MB ~ 50 MB) ]
                                           |
                                           v
                  [ 片外 HBM2e / HBM3 全局显存 (2.0 ~ 3.35 TB/s) ]
```

**程序员必须掌握的四大硬件映射规则**：

1. **静态隔离的 Host 与 Device 代码**：CUDA 通过函数修饰符在编译期明确切分执行域——默认或 `__host__` 函数在 CPU 上串行执行；`__global__` 标记的核函数由 Host 通过 `kernel<<<gridDim, blockDim>>>(args)` 批量启动并在 GPU 上并行执行；`__device__` 函数仅可被 GPU 端核函数或其他设备函数调用。
2. **显式线程规模与越界保护（Slide 24）**：与早期的隐式流映射不同，CUDA 启动的总线程数由程序员显式指定（`gridDim × blockDim`），而**不由数据数组尺寸自动决定**。当数据维度 $N_x, N_y$ 无法被 `blockDim` 整除时，必须向上取整启动网格：
   $$\text{gridDim.x} = \left\lceil \frac{N_x}{\text{blockDim.x}} \right\rceil = \frac{N_x + \text{blockDim.x} - 1}{\text{blockDim.x}}$$
   并在核函数内部对边界块中的多余线程加上显式越界保护 `if (i < Nx && j < Ny)`，防止非法访存踩踏相邻显存。

![Slide 24 CUDA 显式线程配置与越界保护：对于非整除矩阵（11×5），启动 3×2 个线程块、每块 4×3 个线程（共 72 个线程，展开展示 Block(1,1) 的 12 个线程）；边界块中超出数组范围的线程必须通过 if (i < Nx && j < Ny) 拦截](/assets/images/05_cuda_programming_s24.png)

3. **块内线性编号与 Warp 切分公式**：单个线程块一旦被硬件分派到某颗 SM，在其整个生命周期内绝不会迁移到其他 SM。块内三维坐标 `(tx, ty, tz)` 按 **$x$ 维最快、$z$ 维最慢**的顺序展开为线性 ID，并每 32 个连续线程打包为一个硬件 **Warp**：
   $$\text{linear\_tid} = t_x + t_y \cdot \text{blockDim.x} + t_z \cdot \text{blockDim.x} \cdot \text{blockDim.y}$$
   $$\text{warp\_id} = \left\lfloor \frac{\text{linear\_tid}}{32} \right\rfloor, \qquad \text{lane\_id} = \text{linear\_tid} \bmod 32$$
   **性能铁律**：由于同一 Warp 内的 32 个线程在 2D 线程块中沿 `threadIdx.x` 方向连续分布，访问 C/C++ 行主序数组 `A[j][i]` 时，**务必将变化最快的列索引 `i` 绑定到 `threadIdx.x`，行索引 `j` 绑定到 `threadIdx.y`**（正如 Slide 24 所示 `C[j][i] = A[j][i] + B[j][i]`）。若写反为 `A[i][j]`，同一 Warp 的 32 条通道将跨行大步长访存，瞬间摧毁显存合并效率。
4. **单块不整除 32 的隐性资源浪费**：如果配置 `dim3 block(4, 3, 1)`（12 线程），硬件仍必须为它分配完整的 1 个 32 通道 Warp 槽位与 32 份寄存器配额，其中 20 条通道全程空转（利用率仅 $12/32 = 37.5\%$）。因此工程实践要求**线程块总线程数始终设为 32 的整数倍**（常见为 128、256 或 512）。

### 2.2 动态线程块调度与 SM 占用率四重硬件约束

CUDA 编译生成的设备二进制不仅包含指令文本（PTX / SASS），还携带该核函数的精确**资源清单**：每块线程数 $T_{\text{blk}}$、每线程分配的 32-bit 寄存器数 $r$、每块静态与动态共享内存字节数 $M_{\text{blk}}$。

GPU 能够将同一份二进制无缝运行在 16 个 SM 的消费级显卡与 132 个 SM 的数据中心超算卡上，全赖一条最核心的语义假设：**线程块之间完全独立，硬件可以按任意顺序并发或串行调度它们**（No dependencies between thread blocks）。

回顾讲义 Slides 44–53 的经典调度推演：假设一维卷积核函数每块需要 128 线程（4 个 Warp）与 $130 \times 4 = 520\text{ B}$ 共享内存（*注：原课件 Slides 45–53 文字处曾笔误写为 512 B，Slide 40、44、49 的 520 B 为准确值*），主程序启动 1000 个块运行在一颗双 SM、每 SM 仅配备 $1.5\text{ KB}$（1536 B）共享内存的示意 GPU 上：
- 调度器将 Block 0、Block 2 派发到 Core 0（占用 $2 \times 520 = 1040\text{ B}$），将 Block 1、Block 3 派发到 Core 1；
- 此时虽然 Core 0 仍有空闲线程上下文，但尝试塞入第 3 个块时 $3 \times 520 = 1560\text{ B} > 1536\text{ B}$，**受共享内存容量上限阻断**，其余 996 个块留在工作调度队列中排队；
- 一旦 Block 0 在 Core 0 上全部结束并释放上下文 `0..127` 与 520 B 共享内存，调度器立刻无缝补入 Block 4 填满空位，周而复始直至 1000 个块全部执行完毕。

将上述硬件接纳机制推广为精确数学公式，即可得到单 SM 活跃线程块数 $B_{\text{active}}$ 与**理论占用率**（Theoretical Occupancy）的四重物理天花板：

$$W_{\text{blk}} = \left\lceil \frac{T_{\text{blk}}}{32} \right\rceil, \qquad \text{Occupancy} = \frac{W_{\text{active}}}{W_{\max}} = \frac{B_{\text{active}} \cdot W_{\text{blk}}}{W_{\max}}$$

$$B_{\text{active}} = \min\!\left( B_{\text{cap\_blk}},\; B_{\text{cap\_warp}},\; B_{\text{cap\_reg}},\; B_{\text{cap\_smem}} \right)$$

其中四道硬件约束分别展开为：
1. **硬件块槽位上限**：$B_{\text{cap\_blk}} = B_{\max}$（现代架构通常为 32，部分架构如 A100/H100 的块表上限为 32）。
2. **Warp 上下文表上限**：$B_{\text{cap\_warp}} = \left\lfloor \dfrac{W_{\max}}{W_{\text{blk}}} \right\rfloor$。
3. **寄存器堆容量上限（含粒度对齐）**：硬件通常按 $G_{\text{reg}} = 256$ 个 32-bit 寄存器/Warp 的粒度向上对齐分配，单个 Warp 实际消耗：
   $$R_{\text{warp}} = \left\lceil \frac{32 \cdot r}{G_{\text{reg}}} \right\rceil \cdot G_{\text{reg}}$$
   全 SM 寄存器池（$R_{\max} = 65536$，均分到 4 个 Sub-partition 各 $16384$）可容纳的块数为：
   $$B_{\text{cap\_reg}} = \left\lfloor \frac{R_{\max}}{W_{\text{blk}} \cdot R_{\text{warp}}} \right\rfloor$$
   *(关键阈值记忆：在 65536 寄存器 / 2048 线程的 SM 上，满占用率的寄存器红线严格为 $65536 / 2048 = \mathbf{32}$ **寄存器/线程**。一旦 $r > 32$，理论占用率必然跌破 $100\%$；当 $r = 64$ 时占用率天花板直接减半至 $50\%$。)*
4. **共享内存容量上限（含粒度对齐）**：硬件按对齐粒度 $G_{\text{smem}}$（如 128 B 或 256 B）分配，若 $M_{\text{blk}} > 0$：
   $$B_{\text{cap\_smem}} = \left\lfloor \frac{M_{\max}}{\lceil M_{\text{blk}} / G_{\text{smem}} \rceil \cdot G_{\text{smem}}} \right\rfloor$$

<div class="callout takeaway" markdown="1">

**核心工程反直觉：占用率并非越高越好（Little's Law 量化边界）**

新手常把“把 Occupancy 刷到 100%”当作唯一优化目标，这在计算密集型核函数中往往适得其反。依据排队论的**利特尔法则**（Little's Law），要打满 H100 的 $3.35\text{ TB/s}$ 显存带宽并完全掩盖约 $400\text{ ns}$ 的 HBM 延迟，全片只需维持的在途字节数为：
$$\text{In-flight Bytes} = B \times L = 3.35 \times 10^{12}\text{ B/s} \times 400 \times 10^{-9}\text{ s} \approx 1.34\text{ MB}$$
均摊到 132 颗 SM 上，每颗 SM 仅需约 $10.4\text{ KB}$ 在途数据即可饱和总线。如果强行压低每线程寄存器数（例如用 `--maxrregcount=32` 换取 100% 占用率），反而会引发**寄存器溢出**（Register Spilling）落盘到本地显存，或者被迫缩小线程级分块尺寸而削弱数据复用。相反，工业级高性能 GEMM（如 cuBLAS / CUTLASS）经常主动消耗每线程 128–255 个寄存器，将占用率有意压至 **25% 甚至 12.5%**，靠超高指令级并行（ILP）与大寄存器外积分块逼近硬件算力天花板。

</div>

### 2.3 SIMT 条件执行、分支发散重聚栈与 Volta+ 独立线程调度

GPU 呈现给程序员的是单线程标量控制流（**SIMT**，Single Instruction, Multiple Threads），但底层由 32 通道 SIMD 算术阵列锁步执行。当同一 Warp 内的不同线程对条件表达式求值不一致时，就会触发**分支发散**（Divergent Execution）；反之，全 Warp 32 通道走同一路径称为**一致执行**（Coherent Execution）。

考察讲义 Slides 25–28 的条件分支核函数（假设 Warp 内偶数 Lane 满足 `x > 0`，奇数 Lane 不满足）：

```cuda
// PC 0x00: float x = A[i];
// PC 0x04: if (x > 0) {
// PC 0x08:     x = 2.0f * x;        // Then 分支
//          } else {
// PC 0x10:     x = exp(x, 5.0f);    // Else 分支
//          }
// PC 0x18: A[i] = x;                // 立即后支配汇合点 (IPDOM)
```

传统 SIMT 架构使用硬件**分支重聚栈**（SIMT Reconvergence Stack），每条表项记录 `(Reconvergence PC, Next PC, Active Mask)`，完整推演如下：

| 执行阶段 | 当前 PC | 当前 32-bit 活跃掩码 | SIMT 栈状态（栈顶在左） | 有效 ALU 吞吐 |
| :--- | :--- | :--- | :--- | :--- |
| 1. 分支前 | `0x00` | `0xFFFFFFFF`（32 路全活） | `[(-, 0x00, 0xFFFFFFFF)]` | $32/32 = 100\%$ |
| 2. 条件分裂 | `0x04` | 真：`0x55555555`；假：`0xAAAAAAAA` | 压入汇合点与双路径：<br>`(0x18, 0x08, 0x55555555)`（顶）<br>`(0x18, 0x10, 0xAAAAAAAA)`<br>`(-, 0x18, 0xFFFFFFFF)` | 触发分支发散，两条路径将被**串行化** |
| 3. 执行 Then | `0x08` | `0x55555555`（16 路活） | 执行至 `0x18` 命中 Reconv PC，弹出栈顶 | $16/32 = 50\%$（奇数 ALU 输出被掩码丢弃） |
| 4. 执行 Else | `0x10` | `0xAAAAAAAA`（16 路活） | 执行至 `0x18` 命中 Reconv PC，弹出栈顶 | $16/32 = 50\%$（偶数 ALU 输出被掩码丢弃） |
| 5. IPDOM 重聚 | `0x18` | `0xFFFFFFFF`（32 路全活） | `[(-, 0x18, 0xFFFFFFFF)]` | 恢复 $100\%$ 满宽度写回 `A[i] = x` |

**定量发散代价**：若同一 Warp 内部发生 $k$ 路发散，各活跃路径耗时为 $T_1, \dots, T_k$，则整条 Warp 的总耗时为所有非空路径耗时之和：
$$T_{\text{warp}} = \sum_{m=1}^{k} T_m$$
哪怕 32 个线程中只有 **1 个线程**掉入高开销的 `else` 路径，其余 31 个 ALU 也必须陪跑空转。但请注意一个极为关键的边界条件：**分支本身并不一定导致发散**——只要分支判定边界对齐在 Warp 粒度（32 的整数倍）上，例如 `if ((tid / 32) % 2 == 0)`，则同一 Warp 内部掩码恒为全 1 或全 0，**发散代价严格为零**。

<div class="callout algorithm" markdown="1">

**现代硬件演进提示：Volta+ 独立线程调度（Independent Thread Scheduling, ITS）**

自 Volta（SM 7.0）及之后的 Ampere/Hopper 架构起，NVIDIA 为 Warp 内的**每个线程单独配备了私有的 PC 与调用栈**，允许同一 Warp 内发散后的线程细粒度交错执行（从而消除了老架构上 Warp 内抢锁必死的僵局）。然而 ITS 也打破了老一代 CUDA 代码中“同一 Warp 内线程天然隐式锁步同步”的危险假设！在 Volta 及更新架构上编写 Warp 级归约或协作通信时，绝不可省略同步，必须显式使用 `__syncwarp(mask)` 或带活跃掩码的洗牌指令（如 `__shfl_down_sync(0xffffffff, val, offset)`）。

</div>

---

## 三、存储层次与访存双重物理律

### 3.1 地址空间隔离、共享内存协作与一维卷积实战

在标准 CUDA 编程模型中，**Host 内存与 Device 显存拥有完全分离的虚拟地址空间**：
- CPU 代码无法直接解引用 `cudaMalloc` 返回的 `deviceA` 指针（`deviceA[i]` 在主机端是非法访存），必须通过 `cudaMemcpy(..., cudaMemcpyHostToDevice / DeviceToHost)` 经由 PCIe 或 NVLink 显式搬运；
- **统一虚拟内存**（Unified Virtual Memory, UVM，如 `cudaMallocManaged`）提供了单一指针视角，由驱动与 GPU 页错误硬件按需在 Host 与 Device 之间自动迁移内存页（详见 [Lecture 19](../19_virtualmemory/)）。UVM 极大降低了原型开发门槛，但首次缺页迁移延迟高，生产级高性能内核通常仍配合 `cudaMemPrefetchAsync` 或显式 `cudaMemcpyAsync` 流重叠隐藏传输开销。

在 GPU 设备内部，核函数可见三层存储空间，性能差距横跨两个数量级：

| 设备存储层级 | 作用域与生命周期 | 典型片上/片外物理位置 | 访问延迟（周期） | 典型带宽特性 |
| :--- | :--- | :--- | :--- | :--- |
| **私有寄存器（Registers）** | 单线程私有，随线程销毁 | SM Sub-partition 寄存器堆 | ~1 周期 | 最高（~数十 TB/s 聚合） |
| **共享内存（`__shared__`）** | 同线程块共享，随块销毁 | SM 片上统一 SRAM（32-Bank） | ~20–30 周期 | 极高（~15–20+ TB/s 聚合） |
| **全局显存（Global Memory）** | 全 Grid 共享，跨核函数持久 | 片外 HBM2e / HBM3（经 L1/L2） | ~300–600 周期（L2 缺失） | 高（2.0–3.35 TB/s），但远低于片上 SRAM |

*(注：若线程私有局部数组使用了运行时动态下标或寄存器耗尽，编译器会将其落盘至 **Local Memory**——尽管语义上是线程私有，其物理介质却是片外全局显存，仅受 L1/L2 缓存缓冲，极易成为隐蔽的性能杀手。)*

以讲义 Slides 35–37 的 **3 点一维卷积** `output[i] = (input[i] + input[i+1] + input[i+2]) / 3.f` 为例（`THREADS_PER_BLK = 128`）：

![Slide 36 一维卷积朴素版本（Version 1）：每个线程直接从全局显存读取 3 个连续元素计算一个输出，每块 128 个线程共发起 384 次全局读取，相邻线程间存在近 3 倍的重叠冗余访问](/assets/images/05_cuda_programming_s36.png)

观察到同一线程块所需的 128 个输出仅仅依赖长度为 $128 + 2 = 130$ 的连续输入窗口，我们可以用共享内存实现**块内协作加载**（Cooperative Halo Loading）：

```cuda
#define THREADS_PER_BLK 128

__global__ void convolve_smem(int N, const float* __restrict__ input, float* __restrict__ output) {
  int index = blockIdx.x * blockDim.x + threadIdx.x;
  __shared__ float support[THREADS_PER_BLK + 2];

  // 1. 协作搬运：128 个线程各加载主区域 1 个元素，前 2 个线程顺带补齐右边界 2 个 Halo 元素
  if (index < N + 2) {
    support[threadIdx.x] = input[index];
  }
  if (threadIdx.x < 2 && index + THREADS_PER_BLK < N + 2) {
    support[THREADS_PER_BLK + threadIdx.x] = input[index + THREADS_PER_BLK];
  }

  // 2. 块内同步屏障：确保全部 130 个元素写入共享内存完毕后，才允许任何线程读取
  __syncthreads();

  // 3. 完全在片上共享内存中完成 3 点卷积计算
  if (index < N) {
    float result = 0.0f;
    for (int i = 0; i < 3; ++i) {
      result += support[threadIdx.x + i];
    }
    output[index] = result / 3.0f;
  }
}
```

每个线程块的全局内存读取次数直接从 $3 \times 128 = 384$ 次骤降至 $130$ 次（降低 $2.95\times$）。

**关于 CUDA 同步原语的一条重要澄清（对照 Slide 22 与 Slide 38）**：
- **块内屏障 `__syncthreads()`**：等待本线程块内全部线程到达同一指令点，并保证此前对共享/全局内存的写入对块内所有线程可见。
- **原子操作**：如 `atomicAdd(addr, val)`，同时支持全局显存与共享内存，但高竞争热点会导致严重串行化。
- **跨核函数隐式全局屏障**：在同一 CUDA Stream 中，前一个核函数的全部线程彻底完成后，下一个核函数才会启动。需注意 Slide 22 为简化教学写作“核函数调用在所有线程终止后返回”，但实际运行时 **`kernel<<<...>>>(...)` 对 Host CPU 是异步非阻塞的**——CPU 发射完命令即立刻继续执行下一行主机代码，必须调用 `cudaDeviceSynchronize()` 或同步的 `cudaMemcpy` 才会让主机端等待 GPU 计算结束。

### 3.2 全局内存合并访问：32-Byte Sector 事务量化模型

将热点数据搬入共享内存只是第一步，如何高效从 HBM 读入共享内存取决于**全局内存合并访问**（Coalesced Memory Access）。

现代 NVIDIA GPU 的 L1/L2 缓存行大小为 128 字节，但在硬件总线和缓存控制器中进一步切分为 **4 个独立的 32 字节扇区**（32-Byte Sectors），这正是显存事务的最小传输粒度。当一个 Warp（32 线程）同时执行 `float`（4 字节）加载指令时，逻辑有效数据量固定为 $32 \times 4 = 128\text{ B}$。硬件合并单元会统计这 32 个地址落在了多少个互异的 32B 对齐扇区内（记为 $N_{\text{sec}}$）：

$$\text{有效显存总线利用率} = \frac{128\text{ B}}{N_{\text{sec}} \times 32\text{ B}} = \frac{4}{N_{\text{sec}}}$$

| Warp 访存模式 | 通道 `t`（`0..31`）字节地址 | 覆盖字节区间 | 触发 32B Sector 数 $N_{\text{sec}}$ | 实际总线传输量 | 有效带宽利用率 |
| :--- | :--- | :--- | :---: | :---: | :---: |
| 连续对齐（Stride = 1，128B 对齐） | `base + 4*t` | `[0, 128)` | **4** | 128 B | **100%** |
| 连续未对齐（Stride = 1，偏移 +4B） | `base + 4*(t + 1)` | `[4, 132)` | **5**（首尾多跨 1 扇区） | 160 B | **80%** |
| 步长 2 访存（Stride = 2） | `base + 8*t` | `[0, 256)` | **8** | 256 B | **50%** |
| 大步长 / 按列读矩阵（Stride $\ge 8$） | `base + 32*t` 或 `base + 4*N*t` | $\ge 1024\text{ B}$ | **32**（每通道独占 1 扇区） | 1024 B | **12.5%（浪费 $8\times$ 带宽）** |

只要 4 字节元素的访问步长 $s \ge 8$（即相邻线程地址间隔 $\ge 32\text{ B}$），每条通道就各自拉回一整块 32B 扇区却丢弃其中 28 字节，有效显存带宽立刻崩塌至物理峰值的 $1/8$。

### 3.3 共享内存 32-Bank 冲突数论定理与 `+1` 填充消除法

片上共享内存没有缓存行概念，它由 **32 个独立编址、宽度为 4 字节（32-bit Word）的 SRAM Bank** 并行构成，相邻 32-bit 字以循环交错方式映射：

$$\text{Bank}(\text{word\_idx}) = \text{word\_idx} \bmod 32 = \left\lfloor \frac{\text{byte\_addr}}{4} \right\rfloor \bmod 32$$

硬件交叉开关在单个周期内对每个 Bank 最多服务一个地址：
1. **无冲突（1 周期）**：Warp 内 32 个线程落入 32 个互不相同的 Bank；
2. **多播 / 广播例外（Broadcast，1 周期无冲突）**：若多个线程访问**同一 Bank 内的完全相同地址**，硬件广播机制在 1 周期内同时分发给所有请求线程，**零冲突**；
3. **$k$-Way Bank 冲突（$k$ 周期串行）**：若同一 Warp 内有 $k$ 个线程访问**同一 Bank 内的不同字地址**，该条加载/存储指令被硬件拆分为 $k$ 次串行事务，带宽暴跌至 $1/k$。

**通用步长冲突度定理（Stride-$s$ Conflict Theorem）**：当 Warp 内线程 $t \in \{0, 1, \dots, 31\}$ 以固定字步长 $s$ 访问共享内存 `sdata[s * t + c]` 时，两线程 $t_1, t_2$ 发生 Bank 碰撞当且仅当：
$$s \cdot t_1 \equiv s \cdot t_2 \pmod{32} \iff s(t_1 - t_2) \equiv 0 \pmod{32}$$
由初等数论线性同余方程解的个数直接得出，该访存的精确冲突路数为：
$$C(s) = \gcd(s, 32)$$

这一定理带来两条立竿见影的工程推论：
- **任意奇数步长 $s$**（$s = 1, 3, 5, \dots, 33$）均有 $\gcd(s, 32) = 1$，**绝对零 Bank 冲突**；
- **2 的幂步长 $s = 2^m$**（$1 \le m \le 5$）最危险，冲突路数为 $2^m$；当 $s = 32$ 时爆发灾难性的 **32-Way 冲突**（延迟放大 $32\times$）。

**经典解法：`+1` Padding 彻底消灭二维分块列访问冲突**

在 2D 矩阵转置或分块 GEMM 中，若声明 `__shared__ float tile[32][32];`：按行访问 `tile[ty][tx]` 时（同 Warp 内 `ty` 固定、`tx` 步长为 1），零冲突；但按列读取 `tile[tx][ty]` 时，相邻 Lane 线性字索引相差行宽 **32**，恰好撞上 $\gcd(32, 32) = 32$-way 冲突，全部 32 线程堵死在 `Bank ty`。

只需多垫 1 列声明为 `__shared__ float tile[32][33];`（额外 SRAM 成本仅 $1/32 \approx 3.1\%$），按列读取的字索引步长变为 **33**：
$$\text{Bank}(\text{tile}[t][c]) = (33t + c) \bmod 32 = (t + c) \bmod 32$$
因为 $\gcd(33, 32) = 1$，当 $t$ 走遍 $0 \dots 31$ 时恰好双射覆盖全部 32 个独立 Bank，冲突瞬间归零！

```text
未填充: float tile[32][32]                  +1 填充: float tile[32][33]
同 Warp 按列读 tile[t][0] (t = 0..31):       同 Warp 按列读 tile[t][0] (t = 0..31):

Row 0 : [B0 ] [B1 ] [B2 ] ... [B31]         Row 0 : [B0 ] [B1 ] [B2 ] ... [B31] [pad:B0]
Row 1 : [B0 ] [B1 ] [B2 ] ... [B31]         Row 1 : [B1 ] [B2 ] [B3 ] ... [B0 ] [pad:B1]
Row 2 : [B0 ] [B1 ] [B2 ] ... [B31]         Row 2 : [B2 ] [B3 ] [B4 ] ... [B1 ] [pad:B2]
  ...     ^                                   ...     ^
Row 31: [B0 ] [B1 ] [B2 ] ... [B31]         Row 31: [B31] [B0 ] [B1 ] ... [B30] [pad:B31]
          |                                           |
  32 线程全部拥堵在 Bank 0 !                  32 线程完美分散至 B0, B1, ..., B31 !
  ==> 32-Way Conflict (32 周期)               ==> Conflict-Free (1 周期, 提速 32x)
```

---

## 四、工程实战剖析：矩阵乘法（GEMM）与并行归约（Reduction）

### 4.1 实战一：GEMM 两级分块、双旋钮 Roofline 推导与源码纠错

对于 $N \times N$ 单精度浮点矩阵乘法 $C = A \times B$，总计算量固定为 $2N^3\text{ FLOPs}$（$N^3$ 次乘法 + $N^3$ 次加法）。性能的胜负完全取决于能否用**多级数据复用**将**算术强度**（Arithmetic Intensity，$\text{AI} = \text{FLOPs}/\text{Bytes}$）推过硬件 Roofline 拐点。

![Slide 62 朴素矩阵乘法实现（Strawman Matmul）：每个线程独立计算 C 中一个输出元素，需要读取 A 的一整行与 B 的一整列共 2N 次全局显存；全矩阵 N² 个线程合计触发 2N³ 次全局内存访问，算术强度仅 0.25 FLOP/Byte](/assets/images/05_cuda_programming_s62.png)

<div class="callout" markdown="1">

**火眼金睛：原课件 Slide 62 与 Slide 64 源码中的三处隐藏缺陷**

仔细审视原讲义中的矩阵乘法代码，可以挖出三处极易在真实 CUDA 作业中踩坑的细节：
1. **Slide 62 的隐性非合并访存陷阱**：图中将 `x = blockIdx.x * blockDim.x + threadIdx.x` 作为行下标访问 `A[x][k]` 与 `C[x][y]`！由于同一 Warp 内 `threadIdx.x` 连续变化而 `threadIdx.y` 保持不变，32 个线程在每一轮 `k` 都在跨行读取 `A[0][k], A[1][k], ..., A[31][k]`（步长 $N$ 触发 **32 个 Sector**，带宽损失 $8\times$），最终写回 `C[x][y]` 同样非合并！仅将坐标交换为 `C[y][x]` 与 `A[y][k] * B[k][x]`，就能让 `A[y][k]` 变为全 Warp 广播（1 个 Sector）、`B[k][x]` 与 `C[y][x]` 全部变为 100% 合并（4 个 Sector），朴素版即可立获数倍加速。
2. **Slide 64–65 伪代码笔误**：内层计算循环中 `b[:] = sA[ki, threadIdx.x * V : ...]` 误将 `sB` 写成了 `sA`；协作搬运处的 `A[k : k + S, ...]` 误将外层循环变量 `ko` 写成了 `k`。
3. **Slide 64–65 的布局转置前提**：伪代码假定矩阵 $A$ 已预转置（按 `A[ko : ko+S, yblock*L : yblock*L+L]` 切片）。对于标准行主序 $A[M][K]$，协作加载时应顺带转置写入 `sA[S][L + 1]`，才能既保证外积读取沿 `L` 方向连续，又消除共享内存列写 Bank 冲突。

</div>

#### 三代 GEMM 优化的定量算术强度跃迁

通过依次引入**线程级寄存器分块**（每线程计算 $V \times V$ 子块）与**块级共享内存分块**（每线程块计算 $L \times L$ 子块，内维 $K$ 步进切片宽度为 $S$），存储流量按两个完全正交的维度被逐级压缩：

| 优化层级 | 全局显存访问量（元素 / 字节） | 全局显存算术强度 $\text{AI}_{\text{HBM}}$ | 共享内存访问量（元素 / 字节） | 共享内存算术强度 $\text{AI}_{\text{SMEM}}$ | 典型参数（$L=128, V=8$）表现 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **朴素版**（1 元素/线程） | $2N^3$ 元素 / $8N^3\text{ B}$ | $0.25\text{ FLOP/B}$ | $0$ | — | $0.25\text{ FLOP/B}$（严重锁死在 HBM 带宽墙） |
| **优化 1：寄存器分块**（$V \times V$/线程） | $\dfrac{2N^3}{V}$ 元素 / $\dfrac{8N^3}{V}\text{ B}$ | $\dfrac{V}{4}\text{ FLOP/B}$ | $0$ | — | $2.0\text{ FLOP/B}$（仍远低于现代 GPU 算力脊点） |
| **优化 2：SMEM $L\times L$ + Reg $V\times V$** | $\dfrac{2N^3}{L}$ 元素 / $\dfrac{8N^3}{L}\text{ B}$ | $\mathbf{\dfrac{L}{4}\text{ FLOP/B}}$ | $\dfrac{2N^3}{V}$ 元素 / $\dfrac{8N^3}{V}\text{ B}$ | $\mathbf{\dfrac{V}{4}\text{ FLOP/B}}$ | HBM: **$32\text{ FLOP/B}$**<br>SMEM: **$2.0\text{ FLOP/B}$** |

**为什么必须同时拥有 $L$ 和 $V$ 两个独立复用旋钮？**
- **旋钮 $L$（共享内存块边长）决定 HBM 带宽墙能否突破**：每块计算 $L^2$ 个输出需要从全局显存加载 $2NL$ 个元素，全矩阵共 $N^2/L^2$ 个块，故总全局访存压降至 $2N^3/L$。当 $L = 128$ 时，$\text{AI}_{\text{HBM}} = 32\text{ FLOP/B}$，成功跨越主流 GPU 的 FP32 Roofline 拐点（约 $20\text{ FLOP/B}$）。
- **旋钮 $V$（寄存器子块边长）决定共享内存端口是否成为新瓶颈**：若只用共享内存而不做寄存器外积分块（$V=1$），每完成 2 FLOPs 仍需从共享内存读 8 字节，很快撞上共享内存发射带宽墙！引入 $V \times V$ 寄存器外积后，每次从共享内存读取 $2V$ 个浮点数（`regA[V]` 与 `regB[V]`），就能在寄存器堆内执行 $V^2$ 次乘加（$2V^2\text{ FLOPs}$），将共享内存流量再压缩 $V$ 倍。

#### 修正版可运行两级分块 GEMM 内核（含协作搬运与双屏障证明）

```cuda
// 模板参数: 块级输出 Tile L x L, K 维分片宽度 S, 线程级寄存器 Tile V x V
// 线程块维度: dim3 block(L / V, L / V), 共 (L/V)^2 个线程; 网格维度: dim3 grid(N / L, N / L)
template <int L, int S, int V>
__global__ void gemm_two_level_tiled(const float* __restrict__ A,
                                     const float* __restrict__ B,
                                     float* __restrict__ C, int N) {
  // sA 采用转置布局 [S][L + 1] (+1 padding 避免列写冲突)，sB 采用常规布局 [S][L]
  __shared__ float sA[S][L + 1];
  __shared__ float sB[S][L];

  float regC[V][V] = {0.0f};
  float regA[V], regB[V];

  const int bx = blockIdx.x, by = blockIdx.y;
  const int tx = threadIdx.x, ty = threadIdx.y;
  const int nthreads = blockDim.x * blockDim.y;
  const int tid = ty * blockDim.x + tx;

  for (int ko = 0; ko < N; ko += S) {
    // 1. 块内所有线程协作搬运本轮 A(L x S) 与 B(S x L) 分块到共享内存
    for (int j = tid; j < L * S; j += nthreads) {
      int a_row = j / S;  // 0 .. L-1
      int a_col = j % S;  // 0 .. S-1
      sA[a_col][a_row] = A[(by * L + a_row) * N + (ko + a_col)];

      int b_row = j / L;  // 0 .. S-1
      int b_col = j % L;  // 0 .. L-1 (相邻 tid 连续访问 b_col，100% 合并读)
      sB[b_row][b_col] = B[(ko + b_row) * N + (bx * L + b_col)];
    }

    // 屏障 1 (防 RAW 写后读冒险)：所有线程完成 sA/sB 填充后，才允许进入计算读取
    __syncthreads();

    // 2. 寄存器级外积微内核：每轮 ki 仅需 2V 次共享内存读，驱动 V^2 次 FMA (2*V^2 FLOPs)
    #pragma unroll
    for (int ki = 0; ki < S; ++ki) {
      #pragma unroll
      for (int i = 0; i < V; ++i) regA[i] = sA[ki][ty * V + i];
      #pragma unroll
      for (int j = 0; j < V; ++j) regB[j] = sB[ki][tx * V + j];

      #pragma unroll
      for (int i = 0; i < V; ++i)
        #pragma unroll
        for (int j = 0; j < V; ++j)
          regC[i][j] += regA[i] * regB[j];
    }

    // 屏障 2 (防 WAR 读后写冒险)：所有线程消费完本轮 sA/sB 后，才允许下一轮 ko 覆写
    __syncthreads();
  }

  // 3. 将 V x V 寄存器累加结果写回全局内存 C
  for (int i = 0; i < V; ++i)
    for (int j = 0; j < V; ++j)
      C[(by * L + ty * V + i) * N + (bx * L + tx * V + j)] = regC[i][j];
}
```

**双 `__syncthreads()` 缺一不可的严格证明**：
- 删去**屏障 1**，速度快的 Warp 会在慢速 Warp 写完 `sA`/`sB` 之前提前读取，触发 **RAW（Read-After-Write）数据冒险**，读到上一轮残余值或未初始化脏数据；
- 删去**屏障 2**，速度快的 Warp 会抢先折返进入下一轮 `ko + S` 循环并覆写 `sA`/`sB`，破坏慢速 Warp 仍在读取的当前分块，触发 **WAR（Write-After-Read）数据冒险**！

### 4.2 实战二：并行归约的跨块死锁证明与四代内核演进

**并行归约**（Parallel Reduction，如求 $\sum_{i=0}^{n-1} A[i]$）是深度学习系统中 Softmax、LayerNorm、RMSNorm 与全局梯度范数裁剪的核心原语。在 GPU 上实现亿级元素归约，首先必须跨过**跨块同步**这道体系结构分水岭。

#### 为什么 CUDA 原生不提供全局跨块屏障？（确定性死锁证明）

设 GPU 共有 $P$ 颗 SM，单 SM 受限于寄存器与共享内存最多同时常驻 $B_{\text{active}}$ 个线程块，则全片并发在线的最大线程块上限为 $P \cdot B_{\text{active}}$。假设用户为打满全片负载均衡启动了 $G > P \cdot B_{\text{active}}$ 个线程块（例如 $G = 4096$，而全片最多同时驻留 $256$ 块）。

若允许核函数内部调用全局屏障 `__syncgrid()`：
1. 最先上核的 $P \cdot B_{\text{active}}$ 个块抵达 `__syncgrid()` 后原地阻塞，**既不退出也不归还 SM 硬件上下文与共享内存**；
2. 队列中剩余 $G - P \cdot B_{\text{active}}$ 个块永远拿不到 SM 槽位，**永远没有机会执行到 `__syncgrid()`**；
3. 形成不可打破的循环等待，**100% 确定性死锁**！

因此 CUDA 推荐用**多阶段核函数分解**（Kernel Decomposition）实现全局归约：第一轮由 $G$ 个线程块各自将局部数据树形归约为 $G$ 个部分和写入临时数组，利用核函数返回自带的极低开销隐式全局屏障完成同步，再启动第二轮（及必要时的第三轮）同一份核函数将 $G$ 个部分和归约为最终标量。*(注：CUDA 9+ 的 Cooperative Groups 若要启用 `grid.sync()`，必须通过 `cudaLaunchCooperativeKernel` 并在启动前由运行时严格校验 $G \le P \cdot B_{\text{active}}$，本质仍是规避上述死锁不等式。)*

#### 块内归约从朴素到工业极限的四代演进

在单个线程块内部，同样是 $\log_2(\text{blockDim.x})$ 步树形归约，索引映射的微小差异会导致性能天壤之别：

| 演进版本 | 核心归约循环逻辑 | Warp 分支发散状态 | 共享内存 Bank 冲突度 | 架构级瓶颈诊断 |
| :--- | :--- | :--- | :--- | :--- |
| **V1 交错寻址**（`reduce0`，Slides 73–75） | `if (tid % (2*s) == 0)`<br>`sdata[tid] += sdata[tid+s];` | **极度严重**：每条 Warp 内部奇偶线程交替停顿，活跃通道逐轮减半但所有 Warp 仍被迫调度 | 无显著冲突 | **分支发散 + 昂贵整数取模 `%` 指令**双重打击 |
| **V2 跨步索引**（`reduce1`，Slides 76–77） | `int idx = 2 * s * tid;`<br>`if (idx < blockDim.x)`<br>`sdata[idx] += sdata[idx+s];` | **已消除**：所有干活线程紧凑排列在靠前的完整 Warp 中，后半部分 Warp 全员跳过 | **极其严重**：相邻 Lane 索引步长为 $2s$，冲突路数 $C(2s)=\gcd(2s, 32)$，在 $s=16$ 时爆发 **32-Way 冲突** | 拆东墙补西墙：消除了分支发散，却直接引爆共享内存 Bank 冲突 |
| **V3 顺序寻址**（`reduce2`，Slides 81–82） | `for (s=blockDim.x/2; s>0; s>>=1)`<br>`if (tid < s) sdata[tid] += sdata[tid+s];` | **已消除**（直到 $s < 32$ 仅剩最后 1 个 Warp） | **0 冲突**：相邻线程访问 `tid` 与 `tid+s` 步长恒为 1 | 讲义收官黄金版；仅余两个微隙：加载后半数线程立即闲置，且最后 5 轮仍有共享内存与屏障开销 |
| **V4 生产极限版**（First-Add + Warp Shuffle） | 加载全局内存时先将两段相加；当 $s \le 16$ 时切换至寄存器内 `__shfl_down_sync` 蝶形归约 | 仅最后一个 Warp 内自然折半 | **最后 32 元素零共享内存访问、零 `__syncthreads()`** | 工业界标准（CUB / PyTorch Softmax / LayerNorm 底层实现），逼近 HBM 只读带宽上限 |

### 4.3 高频 CUDA 工程陷阱清单（Pitfalls Checklist）

在进入自测推导前，用这张清单检视任何一段新写的 CUDA 核函数：
- **条件分支内误放 `__syncthreads()`**：`__syncthreads()` 必须处于块内所有线程**一致到达**的控制流路径上；一旦被包进 `if (tid < s)` 等非一致分支中，未进入分支的线程永远不会抵达屏障，核函数必然死锁挂起。
- **2D 网格索引 `x`/`y` 写反**：牢记 `threadIdx.x` 对应 Warp 内连续 Lane，行主序数组最内维（列下标）必须由 `threadIdx.x` 驱动。
- **隐式 Warp 锁步假设**：Volta+ 架构具备独立线程调度（ITS），切勿依赖“未加同步但同一 Warp 应该一起跑完”的旧式 `volatile` 共享内存归约写法，一律改用 `__shfl_down_sync` 或 `__syncwarp`。
- **共享内存步长撞上 2 的幂**：每当看到 2D 共享内存按列访问或按步长 $2s$ 索引时，立即心算 $\gcd(s, 32)$；若是 $32 \times 32$ 方阵，果断加 1 列 padding 变为 `[32][33]`。
- **忽略核函数异步发射导致计时/错误排查失真**：直接用 CPU 计时器包住 `kernel<<<...>>>()` 测到的只是“命令入队微秒耗时”，必须在计时终点与错误检查前调用 `cudaDeviceSynchronize()` 与 `cudaGetLastError()`。

---

## 五、深度工程自测题（含完整定量推导）

以下四道综合自测题覆盖本讲全部核心量化模型（占用率、Sector 合并、Bank 冲突、GEMM 分块约束与归约同步死锁），建议先独立在草稿纸上完成推导，再展开核对解析。

<details class="problem-details">
<summary>自测题 1：A100 SM 占用率四重硬件边界精确推导与瓶颈迁移诊断</summary>
<div class="details-body" markdown="1">

**题目**：某 CUDA 核函数运行在 **NVIDIA A100** 上，单 SM 硬件规格如下：
- 最大常驻 Warp 数 $W_{\max} = 64$，最大常驻线程块数 $B_{\max} = 32$；
- 32-bit 寄存器堆总量 $R_{\max} = 65536$（均分到 4 个 Sub-partition 各 $16384$），寄存器分配粒度 $G_{\text{reg}} = 256$ 寄存器/Warp；
- 配置可用共享内存上限 $M_{\max} = 164\text{ KB}$，分配粒度 $G_{\text{smem}} = 128\text{ B}$。

当前核函数配置为：线程块 `dim3 block(16, 16, 1)`，编译器 `ptxas` 报告每线程消耗 $r = 40$ 个 32-bit 寄存器，每线程块申请共享内存 $M_{\text{blk}} = 48\text{ KB}$。

1. 分别计算四道硬件约束下的单 SM 最大可驻留线程块数 $B_{\text{cap\_blk}}, B_{\text{cap\_warp}}, B_{\text{cap\_reg}}, B_{\text{cap\_smem}}$。
2. 求解最终单 SM 活跃线程块数 $B_{\text{active}}$、理论占用率以及当前瓶颈资源。
3. 若重构分块将每块共享内存压缩至 $24\text{ KB}$，新的占用率是多少？瓶颈发生了怎样的迁移？如果此时又强行把 `r` 从 40 压降到 33（仅差 1 个寄存器没降到 32），$B_{\text{cap\_reg}}$ 会发生什么出人意料的阶梯变化？

**完整推导解析**：

1. **前置量**：每块线程数 $T_{\text{blk}} = 16 \times 16 = 256$，每块 Warp 数 $W_{\text{blk}} = 256 / 32 = 8\text{ Warps}$。
   - **块槽位上限**：$B_{\text{cap\_blk}} = 32$。
   - **Warp 上限**：$B_{\text{cap\_warp}} = \lfloor 64 / 8 \rfloor = 8$。
   - **寄存器堆上限**：单 Warp 原始需求 $32 \times 40 = 1280$，恰好为 $256 \times 5$，故 $R_{\text{warp}} = 1280$。每块消耗 $8 \times 1280 = 10240$ 个寄存器（均摊到 4 个 Sub-partition，每子区 $2560 \le 16384$）：
     $$B_{\text{cap\_reg}} = \left\lfloor \frac{65536}{10240} \right\rfloor = 6$$
   - **共享内存上限**：$48\text{ KB}$ 整除 $128\text{ B}$：
     $$B_{\text{cap\_smem}} = \left\lfloor \frac{164\text{ KB}}{48\text{ KB}} \right\rfloor = 3$$

2. **最终占用率与当前瓶颈**：
   $$B_{\text{active}} = \min(32, 8, 6, 3) = \mathbf{3\text{ Blocks / SM}}$$
   活跃 Warp 数 $= 3 \times 8 = 24$，理论占用率 $= 24 / 64 = \mathbf{37.5\%}$，当前瓶颈为**共享内存容量**。

3. **共享内存降至 $24\text{ KB}$ 与寄存器粒度阶梯效应**：
   - 共享内存新上限：$B_{\text{cap\_smem}}' = \lfloor 164 / 24 \rfloor = 6$。此时 $B_{\text{active}}' = \min(32, 8, 6, 6) = \mathbf{6\text{ Blocks / SM}}$，活跃 Warp 数跃升至 $48$，占用率翻倍至 **$75\%$**，瓶颈由纯共享内存转为**共享内存与寄存器堆共同锁死**。
   - 当 $r = 33$ 时，单个 Warp 原始需 $32 \times 33 = 1056$ 个寄存器，由于硬件按 $G_{\text{reg}} = 256$ **向上对齐**，实际分配：
     $$R_{\text{warp}} = \left\lceil \frac{1056}{256} \right\rceil \times 256 = 5 \times 256 = 1280$$
     这与 $r = 40$ 消耗的物理寄存器**完全一样**！于是 $B_{\text{cap\_reg}}$ 纹丝不动仍为 $6$。唯有把 $r$ 严格压至 $\le 32$，使 $R_{\text{warp}}$ 掉回 $1024$，寄存器上限才能一举跃升至 $\lfloor 65536 / (8 \times 1024) \rfloor = 8$（解锁 $100\%$ 占用率潜力）。这就是 CUDA 调优中著名的**寄存器分配粒度悬崖（Granularity Cliff）**。

</div>
</details>

<details class="problem-details">
<summary>自测题 2：2D 矩阵转置的 32B Sector 合并与 32-Bank 冲突联合诊断</summary>
<div class="details-body" markdown="1">

**题目**：给定 $N \times N$（$N = 1024$）行主序单精度矩阵，输入与输出指针均 128B 对齐，线程块维度为 `dim3 block(32, 32)`。对比以下两个矩阵转置核函数：

```cuda
// 版本 A：直接转置
__global__ void transpose_naive(const float* in, float* out, int N) {
  int x = blockIdx.x * 32 + threadIdx.x;
  int y = blockIdx.y * 32 + threadIdx.y;
  out[x * N + y] = in[y * N + x];
}

// 版本 B：共享内存分块转置（无 Padding）
__global__ void transpose_smem(const float* in, float* out, int N) {
  __shared__ float tile[32][32];
  int x = blockIdx.x * 32 + threadIdx.x;
  int y = blockIdx.y * 32 + threadIdx.y;
  tile[threadIdx.y][threadIdx.x] = in[y * N + x];
  __syncthreads();
  int ox = blockIdx.y * 32 + threadIdx.x;
  int oy = blockIdx.x * 32 + threadIdx.y;
  out[oy * N + ox] = tile[threadIdx.x][threadIdx.y];
}
```

1. 在**版本 A** 中，单个 Warp 执行全局读 `in[y*N + x]` 和全局写 `out[x*N + y]` 分别触发多少个 32B Sector 事务？各自有效带宽利用率是多少？
2. 在**版本 B** 中，全局读/写的 Sector 事务数各为多少？共享内存写 `tile[ty][tx]` 与共享内存读 `tile[tx][ty]` 的 Bank 冲突路数各为多少？
3. 如何仅修改 **1 个字符**让版本 B 同时达到全局 100% 合并与共享内存 0 冲突？

**完整推导解析**：

1. **版本 A 定量剖析**：
   同一 Warp 内 `threadIdx.y` 固定，`threadIdx.x` 遍历 $0 \dots 31$：
   - **读取 `in[y*N + x]`**：相邻 Lane 相差 4 字节，32 通道连续覆盖 128B 且 128B 对齐 $\implies$ **$N_{\text{sec}} = 4$**，有效带宽利用率 **$100\%$**。
   - **写入 `out[x*N + y]`**：相邻 Lane 相差 $N = 1024$ 个 `float`（$4096\text{ B} \gg 32\text{ B}$），落入 32 个完全离散的扇区 $\implies$ **$N_{\text{sec}} = 32$**（传输 1024 B 仅 128 B 有效），写带宽利用率暴跌至 **$12.5\%$**。

2. **版本 B 定量剖析**：
   - **全局读 `in[y*N + x]` 与全局写 `out[oy*N + ox]`**：`x` 与 `ox` 均由 `threadIdx.x` 连续驱动，两者全部 **100% 合并**，各自仅触发 **4 个 32B Sector**！共享内存成功充当了“片上转置中转站”，把昂贵的跨行全局写转化成了片上行为。
   - **共享内存写 `tile[ty][tx]`**：步长 $s = 1 \implies C(1) = \gcd(1, 32) = 1$，**零冲突（1 周期）**。
   - **共享内存读 `tile[tx][ty]`**：`tx` 在行维变化，线性字步长 $s = 32 \implies C(32) = \gcd(32, 32) = \mathbf{32\text{-Way Bank 冲突}}$，32 个通道全部撞死在 `Bank ty`，串行耗时 32 周期！

3. **一字修复方案**：
   将 `__shared__ float tile[32][32];` 改为 `__shared__ float tile[32][33];`。改后全局读写维持 4 Sector（100% 合并），共享内存行写步长仍为 1（0 冲突），列读步长变为 33，$\gcd(33, 32) = 1$（**0 冲突、1 周期完成**），端到端带宽可直接逼近 GPU HBM 峰值拷贝速度的 $85\%\text{–}90\%$。

</div>
</details>

<details class="problem-details">
<summary>自测题 3：两级分块 GEMM 的参数（L, S, V）硬件可行域与 Roofline 算术强度联立求解</summary>
<div class="details-body" markdown="1">

**题目**：在 **NVIDIA H100**（单 SM 寄存器上限 $65536$，单线程寄存器硬上限 $255$，可用共享内存上限 $228\text{ KB}$，FP32 峰值算力 $67\text{ TFLOP/s}$，HBM3 峰值带宽 $3.35\text{ TB/s}$）上部署本讲的 `gemm_two_level_tiled<L, S, V>` 核函数（采用单缓冲，`sA[S][L+1]` 与 `sB[S][L]` 均为 `float`）。

请针对两组候选超参数进行量化可行性与性能评估：
- **方案甲**：$L = 128, S = 16, V = 8$；
- **方案乙**：$L = 128, S = 16, V = 16$。

1. 计算 H100 的 FP32 Roofline 拐点（Ridge Point）是多少 FLOP/Byte？方案甲的全局算术强度 $\text{AI}_{\text{HBM}}$ 能否突破该拐点？
2. 分别核算**方案甲**与**方案乙**的每块线程数 $T_{\text{blk}}$、每块共享内存用量 $M_{\text{blk}}$，以及仅考虑 `regC[V][V] + regA[V] + regB[V]` 时的每线程下界寄存器数 $r_{\min}$。
3. 解释为什么**方案乙在硬件上根本无法高效运行（必然爆发严重 Register Spilling）**，而方案甲在单 SM 上最多能并发驻留几个线程块（假设方案甲加上循环控制变量后实际每线程消耗 $r = 104$ 个寄存器）？

**完整推导解析**：

1. **H100 FP32 算力脊点与方案甲算术强度**：
   $$\text{AI}_{\text{ridge}} = \frac{67 \times 10^{12}\text{ FLOP/s}}{3.35 \times 10^{12}\text{ B/s}} = \mathbf{20.0\text{ FLOP/Byte}}$$
   方案甲（$L = 128$）的全局显存算术强度为：
   $$\text{AI}_{\text{HBM}} = \frac{L}{4} = \frac{128}{4} = \mathbf{32.0\text{ FLOP/Byte}} > 20.0\text{ FLOP/Byte}$$
   方案甲成功越过 HBM 带宽墙，进入计算受限（Compute-Bound）区间！

2. **两方案的资源用量核算**：
   - **每块共享内存用量**（两方案 $L, S$ 相同）：
     $$M_{\text{blk}} = 4 \times \big(16 \times 129 + 16 \times 128\big) = 4 \times 4112 = 16448\text{ B} \approx \mathbf{16.06\text{ KB}}$$
     对 $228\text{ KB}$ 共享内存非常宽松（即便改用双缓冲流水线也仅需 $32.1\text{ KB}$）。
   - **方案甲（$V = 8$）**：
     - 线程块尺寸：$(128/8) \times (128/8) = 16 \times 16 = \mathbf{256}$ 线程（8 Warps，完美 32 的倍数）；
     - 最小数组寄存器需求：$r_{\min} = V^2 + 2V = 64 + 16 = \mathbf{80}$ 个 32-bit 寄存器，远低于单线程 255 上限，留有充裕余量给地址指针与循环计数。
   - **方案乙（$V = 16$）**：
     - 线程块尺寸：$(128/16) \times (128/16) = 8 \times 8 = \mathbf{64}$ 线程（仅 2 Warps，难以喂饱 SM 内 4 个 Sub-partition！）；
     - 最小数组寄存器需求：$r_{\min} = 16^2 + 2 \times 16 = 256 + 32 = \mathbf{288} > \mathbf{255}$！

3. **方案乙失效根源与方案甲驻留块数**：
   - **方案乙必然溢出**：单线程物理寄存器硬上限为 255，仅 `regC[16][16]` 本身就占满 256 个槽位，编译器被迫把大量累加器溢出到 Local Memory（片外显存/L1 反复读写），瞬间彻底摧毁寄存器分块初衷；同时每块仅 2 个 Warp 无法覆盖 4 个 SM Sub-partition，造成子区算力闲置。
   - **方案甲驻留块数计算**（$W_{\text{blk}} = 8, r = 104$）：
     - 每 Warp 寄存器对齐：$32 \times 104 = 3328$；$\lceil 3328 / 256 \rceil \times 256 = 13 \times 256 = 3328$（整除）；
     - 每块寄存器：$8 \times 3328 = 26624$；
     - $B_{\text{cap\_reg}} = \lfloor 65536 / 26624 \rfloor = \mathbf{2\text{ Blocks / SM}}$（活跃 Warp $= 16$，理论占用率 $25\%$）。
     虽然占用率仅为 $25\%$，但每块 8 个 Warp 均匀喂饱全部 4 个 Sub-partition（每子区常驻 4 个 Warp），配合 $V=8$ 外积循环展开带来的极高 ILP，往往能在 H100 上跑出远高于 100% 占用率朴素内核的真实 TFLOP/s。

</div>
</details>

<details class="problem-details">
<summary>自测题 4：并行归约条件屏障死锁剖析与生产级 Warp Shuffle 终极重构</summary>
<div class="details-body" markdown="1">

**题目**：某工程师在编写顺序寻址块内并行归约时，试图“减少空闲线程的同步开销”，写出了如下代码：

```cuda
// 存在致命并发缺陷的代码！
for (unsigned int s = blockDim.x / 2; s > 0; s >>= 1) {
  if (threadIdx.x < s) {
    sdata[threadIdx.x] += sdata[threadIdx.x + s];
    __syncthreads();  // <-- 注意此处位置！
  }
}
```

1. 解释为什么上述代码在 GPU 上运行必然触发**确定性死锁（Kernel Hang / Timeout）**。
2. 当归约进行到仅剩最后 32 个元素（`s <= 16`，完全落在 Warp 0 内）时，给出结合 **First-Add-During-Load** 与 **Volta+ 安全 Warp Shuffle 指令 `__shfl_down_sync`** 的完整生产级并行归约核函数，并量化说明其相比讲义 V3（顺序寻址版）省去了哪些硬件开销。

**完整推导解析**：

1. **条件分支内 `__syncthreads()` 的死锁根源**：
   `__syncthreads()` 要求线程块内**全部 `blockDim.x` 个线程都执行到同一条屏障 PC** 才能放行。当它被放入 `if (threadIdx.x < s)` 内部后，第一轮迭代中后半部分线程（`threadIdx.x >= blockDim.x / 2`）直接绕过 `if` 块执行完毕循环，永远不会到达该屏障；前半部分线程则永久卡死在屏障处苦等后半部分线程到来，线程块 100% 死锁。正确做法是始终把 `__syncthreads()` 置于 `if` 语句外部的统一控制流路径上。

2. **生产级终极并行归约实现（First-Add + Warp Shuffle）**：

```cuda
__device__ __forceinline__ float warpReduceSum(float val) {
  // 0xffffffff 显式声明 32 通道全参与，严格兼容 Volta+ 独立线程调度 (ITS)
  #pragma unroll
  for (int offset = 16; offset > 0; offset >>= 1) {
    val += __shfl_down_sync(0xffffffff, val, offset);
  }
  return val;
}

__global__ void reduce_production(const float* __restrict__ g_idata,
                                  float* __restrict__ g_odata, int N) {
  extern __shared__ float sdata[];
  const unsigned int tid = threadIdx.x;
  const unsigned int idx = blockIdx.x * (blockDim.x * 2) + tid;

  // 1. First-Add-During-Load：单块处理 2*blockDim.x 个元素，加载阶段先合并一半，
  //    网格块数减半，同时消除 V3 第一轮归约时一半线程彻底闲置的浪费
  float sum = 0.0f;
  if (idx < N) sum += g_idata[idx];
  if (idx + blockDim.x < N) sum += g_idata[idx + blockDim.x];
  sdata[tid] = sum;
  __syncthreads();

  // 2. 块内顺序寻址归约至 32 个元素（零分支发散、零 Bank 冲突、屏障置于 if 之外）
  for (unsigned int s = blockDim.x / 2; s >= 32; s >>= 1) {
    if (tid < s) {
      sdata[tid] += sdata[tid + s];
    }
    __syncthreads();
  }

  // 3. 最后 32 个元素移入 Warp 0 私有寄存器，用蝶形 Shuffle 原语完成终局归约
  if (tid < 32) {
    float val = sdata[tid];
    val = warpReduceSum(val);
    if (tid == 0) {
      g_odata[blockIdx.x] = val;
    }
  }
}
```

**相比 V3 的定量硬件收益**：
- **First-Add-During-Load**：将启动的总线程块数减半、块内共享内存归约总迭代次数少 1 轮，且所有加载线程都做了有效加法；
- **Warp Shuffle 终局归约**：将最后 5 轮归约（$s = 16, 8, 4, 2, 1$）从 5 次“共享内存加载 + 加法 + 共享内存写回 + 全块 `__syncthreads()` 同步”压缩为 5 条片上寄存器直连洗牌指令，**彻底清零最后 5 轮的共享内存流量与全块屏障延迟**，使整个内核实测吞吐直逼 GPU HBM 只读带宽极限。

</div>
</details>
