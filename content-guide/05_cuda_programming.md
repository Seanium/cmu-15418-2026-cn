现代 GPU 的性能奇迹并非源于更高的单核主频，而是源于**彻底重塑芯片硅片面积的分配哲学**：放弃 CPU 用于加速单线程串行执行的大容量末级缓存、深度分支预测器与复杂乱序执行（OoO）重排序缓冲区，将绝大多数晶体管投入**高密度 SIMD/SIMT 算术阵列、海量片上寄存器堆（实现零开销硬件上下文切换）以及高带宽 HBM 显存子系统**。本精学指南从硬件微架构出发，系统打通 NVIDIA SM 四分片调度、四重占用率（Occupancy）硬件边界推导、SIMT 分支重聚栈、全局内存 32B 扇区合并事务数学、共享内存 32-Bank 冲突与 `+1` 填充理论，以及分块 GEMM 与并行归约的工程极限优化。

---

## 一、体系定位与设计哲学：从可编程渲染管线到低抽象距离的 SIMT

在 Lecture 03–04 中，我们已经看到提升计算吞吐量的三大武器：多核（Multi-core）、单核内 SIMD 向量化与细粒度硬件多线程（SMT/延迟隐藏）。GPU 正是将这三者推向物理极限的**吞吐量导向处理器（Throughput-Oriented Processor）**。

最初，3D 图形渲染管线通过将顶点着色器与片元着色器并行映射到数以百万计的独立顶点/像素流上，天然形成了大规模数据并行计算模型。2007 年推出的 CUDA 将这种数据并行模型从图形 API 的束缚中解放出来，以**低抽象距离（Low Abstraction Distance）**原则直接向程序员暴露了 GPU 的三级并行与三级存储硬件事实。

![图形着色语言与可编程渲染管线：顶点处理（Vertex Processing）与片元处理（Fragment Processing）阶段将数据并行核函数映射到大规模输入元素流，这是现代 CUDA GPGPU 编程模型的架构起源](/assets/images/05_cuda_programming_s04.png)

<div class="callout takeaway" markdown="1">
**核心架构洞察：CPU 最小化单线程延迟（Latency），GPU 最大化聚合吞吐量（Throughput）**

- **CPU 策略**：利用多级大缓存、乱序发射窗口（ROB）与硬件预取，尽量让**单条线程**以最低延迟完成；线程上下文切换需经操作系统内核，耗时微秒级（数千周期）。
- **GPU 策略**：单条线程执行很慢且缺乏复杂分支预测，但单个 SM 同时在片上寄存器堆中常驻多达 **64 个 Warp（2048 个线程）**。只要当前 Warp 因 HBM 访存（延迟约 $300\text{–}600$ 周期）停顿，Warp 调度器即可在 **0 周期切换开销**下瞬间切往另一个就绪 Warp 发射指令，以海量线程级并行（TLP）彻底吞噬访存延迟。
</div>

---

## 二、NVIDIA SM 硬件微架构全景图解与执行映射

理解一切 CUDA 性能优化的前提，是将逻辑上的 `Grid → Block → Thread` 精准映射到物理硬件 `GPU → SM → Warp → Lane` 上。

### 2.1 NVIDIA 现代 SM（Streaming Multiprocessor）内部微架构

现代 NVIDIA GPU（Volta / Ampere / Hopper 世代）的一个典型 SM 内部划分为 **4 个对称的处理子区（Processing Blocks / Sub-partitions）**，共享同一块片上 L1 数据缓存与共享内存统一 SRAM 阵列：

```text
+======================================================================================+
|                    NVIDIA Streaming Multiprocessor (SM) 微架构示意                     |
+======================================================================================+
|                      L1 Instruction Cache (指令缓存)                                  |
+------------------------------------------+-------------------------------------------+
|   Sub-partition 0 (Warp Scheduler 0)     |   Sub-partition 1 (Warp Scheduler 1)      |
|  +------------------------------------+  |  +-------------------------------------+  |
|  | Warp Scheduler + Dispatch Unit     |  |  | Warp Scheduler + Dispatch Unit      |  |
|  | (每周期从驻留 <=16 Warp 中选 1 发射) |  |  | (每周期从驻留 <=16 Warp 中选 1 发射)  |  |
|  +------------------------------------+  |  +-------------------------------------+  |
|  | Register File: 16K x 32-bit (64KB) |  |  | Register File: 16K x 32-bit (64KB)  |  |
|  +------------------------------------+  |  +-------------------------------------+  |
|  | 16/32x FP32 | 16x INT32 | 1x Tensor|  |  | 16/32x FP32 | 16x INT32 | 1x Tensor |  |
|  | Core        | ALU       | Core     |  |  | Core        | ALU       | Core      |  |
|  | 4x LD/ST    | 4x SFU    |          |  |  | 4x LD/ST    | 4x SFU    |           |  |
|  +------------------------------------+  |  +-------------------------------------+  |
+------------------------------------------+-------------------------------------------+
|   Sub-partition 2 (Warp Scheduler 2)     |   Sub-partition 3 (Warp Scheduler 3)      |
|  [对称结构：Warp Scheduler + 64KB 寄存器堆 + FP32/INT32/Tensor/LDST/SFU 流水线]         |
+------------------------------------------+-------------------------------------------+
|               32-Bank Crossbar Interconnect (片上高速交叉开关)                         |
+--------------------------------------------------------------------------------------+
|  Unified L1 Data Cache / Shared Memory SRAM (96KB~256KB 可配置切分, 32 个 4B Bank)    |
+==========================================+===========================================+
                                           | (经片上互连网络)
                                           v
                        [ 共享 L2 Cache (40MB ~ 50MB) ]
                                           |
                                           v
                  [ 片外 HBM2e / HBM3 全局显存 (2 ~ 3.35 TB/s) ]
```

**图解中的四个关键硬件硬约束**：
1. **单块不跨 SM**：一个线程块（Thread Block）一旦被硬件工作调度器（GigaThread Engine）分派给某个 SM，在其完整生命周期内绝不会迁移到其他 SM，块内所有线程共享该 SM 分配给本块的 Shared Memory 与同步屏障电路。
2. **Warp 绑定子区**：线程块按线性线程号切分为每组 **32 个连续线程**的 Warp，轮询分配给 4 个 Sub-partition；每个 Sub-partition 的寄存器堆固定为 $16\text{K} \times 32\text{-bit} = 64\text{ KB}$（全 SM 共 $64\text{K} \times 32\text{-bit} = 256\text{ KB}$）。
3. **块内线程线性编号与 Warp 映射公式**：对于三维线程块 `(blockDim.x, blockDim.y, blockDim.z)`，线程 `(tx, ty, tz)` 的线性 ID、所属 Warp 编号及 Warp 内通道号（Lane ID）严格满足：

$$\text{linear\_tid} = t_x + t_y \cdot \text{blockDim.x} + t_z \cdot \text{blockDim.x} \cdot \text{blockDim.y}$$

$$\text{warp\_id} = \left\lfloor \frac{\text{linear\_tid}}{32} \right\rfloor, \qquad \text{lane\_id} = \text{linear\_tid} \bmod 32$$

![CUDA 显式线程配置与越界保护：Grid 包含 3×2 个线程块，Block(1,1) 包含 4×3 个线程；在非整除维度（11×5）下，边界块中的冗余线程必须由 if (i < Nx && j < Ny) 屏蔽写入](/assets/images/05_cuda_programming_s24.png)

> **工程细节**：正因为 `threadIdx.x` 处于线性编号的**最内维（变化最快）**，同一 Warp 内的 32 个线程在 2D 网格中沿 $x$ 方向连续排列。因此，在 C/C++ 行主序（Row-Major）二维数组 `A[j][i]` 中，**必须让 `i`（列索引）对应 `threadIdx.x`，`j`（行索引）对应 `threadIdx.y`**，才能保证同 Warp 线程访问连续地址实现全局内存合并！若写反（`A[i][j]`），将瞬间触发跨行大步长访存，带宽暴跌数倍。

---

## 三、Warp SIMT 执行与分支发散重聚栈（Reconvergence Stack）机制

GPU 的执行模式称为 **SIMT（Single Instruction, Multiple Threads）**：程序员以标量单线程视角编写代码（允许任意分支与循环），硬件在底层的 32 通道 SIMD 流水线上以 **32-bit 活跃执行掩码（Active Mask）** 维护所有通道的真值状态。

### 3.1 硬件 SIMT 重聚栈（IPDOM Reconvergence Stack）逐步推演

考察讲义中的条件分支核函数（假设 Warp 中偶数 Lane 满足 `x > 0`，奇数 Lane 不满足）：

```cuda
// PC 0x00: float x = A[i];
// PC 0x04: if (x > 0) {
// PC 0x08:     x = 2.0f * x;         // Then 分支
//          } else {
// PC 0x10:     x = exp(x, 5.0f);     // Else 分支
//          }
// PC 0x18: A[i] = x;                 // 后支配节点 (Immediate Post-Dominator, IPDOM)
```

传统 SIMT 硬件通过一个**分支同步栈（SIMT Stack）**管理嵌套分支，栈中每条表项为三元组 `(Reconvergence PC, Next PC, Active Mask)`：

| 执行阶段 | 当前执行 PC | 当前 Active Mask（32-bit） | SIMT 栈内容（栈顶在左） | 硬件流水线实际吞吐 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 进入分支前** | `0x00` | `0xFFFFFFFF`（32 路全活） | `[(-, 0x00, 0xFFFFFFFF)]` | $32/32 = 100\%$ |
| **2. 分支判定分裂** | `0x04` | 偶数位 `0x55555555` 为真<br>奇数位 `0xAAAAAAAA` 为假 | 压入汇合点与双分支：<br>`(0x18, 0x08, 0x55555555)` (栈顶)<br>`(0x18, 0x10, 0xAAAAAAAA)`<br>`(-, 0x18, 0xFFFFFFFF)` | 检测到掩码非全 0 且非全 1，触发**分支发散（Divergence）** |
| **3. 执行 Then 分支** | `0x08` | `0x55555555`（16 路活） | 执行完毕遇到 `Reconv PC = 0x18`，弹出栈顶 | $16/32 = 50\%$（奇数 ALU 被屏蔽丢弃结果） |
| **4. 执行 Else 分支** | `0x10` | `0xAAAAAAAA`（16 路活） | 执行完毕遇到 `Reconv PC = 0x18`，弹出栈顶 | $16/32 = 50\%$（偶数 ALU 被屏蔽丢弃结果） |
| **5. IPDOM 汇合** | `0x18` | `0xFFFFFFFF`（32 路全活） | `[(-, 0x18, 0xFFFFFFFF)]` | 恢复 $100\%$ 满性能并行写回 `A[i] = x` |

**定量代价**：若一个 Warp 内部发生 $k$ 路互不相同的分支发散，且各分支耗时分别为 $T_1, T_2, \dots, T_k$，则该 Warp 必须串行经历所有至少包含 1 个活跃线程的分支，总耗时为：

$$T_{\text{warp}} = \sum_{m=1}^{k} T_m$$

哪怕 32 个线程中只有 **1 个线程**走入了慢速路径（例如 `exp`），整个 Warp 的其余 31 个 ALU 也必须空转等待该路径彻底完成。相反，如果分支边界正好对齐在 **32 线程的整数倍**上（例如 `if (warp_id % 2 == 0)`），同一 Warp 内 32 个线程的掩码全为 `0xFFFFFFFF` 或全为 `0x00000000`，**完全不会产生分支发散**。

<div class="callout algorithm" markdown="1">
**现代硬件演进注记：Volta+ 独立线程调度（Independent Thread Scheduling, ITS）**

自 NVIDIA Volta（SM 7.0）及之后的 Ampere/Hopper 架构起，硬件不再仅维护单个 Warp 级共享 PC，而是为**每个线程单独维护私有的 PC 与调用栈**，允许同一 Warp 内已发散的线程细粒度交错执行（从而支持 Warp 内基于锁的无死锁协作）。但需特别注意：**ITS 打破了老架构上“同一 Warp 天然锁步（Lockstep）同步”的隐式假设**！在 Volta 及更新架构上执行 Warp 级数据交换或归约时，必须显式调用 `__syncwarp(mask)` 或使用带掩码的 Warp Shuffle 原语（如 `__shfl_down_sync`）。
</div>

---

## 四、SM 占用率（Occupancy）四重硬件约束精确推导

**理论占用率（Theoretical Occupancy）** 定义为单个 SM 上实际可并发驻留的活跃 Warp 数与该 SM 硬件支持的最大 Warp 数之比：

$$\text{Occupancy} = \frac{W_{\text{active}}}{W_{\max}} = \frac{B_{\text{active}} \cdot W_{\text{blk}}}{W_{\max}}$$

其中 $W_{\text{blk}} = \left\lceil \frac{T_{\text{blk}}}{32} \right\rceil$ 为单个线程块包含的 Warp 数（若 `blockDim` 不是 32 的倍数，最后一个 Warp 的空闲通道依然占用完整的硬件 Warp 槽位与寄存器资源！）。

单个 SM 能够同时容纳的活跃线程块数 $B_{\text{active}}$ 同时受限于**四道硬性物理天花板**，取四者的最小值：

$$B_{\text{active}} = \min\!\left( B_{\text{cap\_blk}},\; B_{\text{cap\_warp}},\; B_{\text{cap\_reg}},\; B_{\text{cap\_smem}} \right)$$

### 4.1 四重约束的数学公式逐项展开

1. **最大驻留线程块数限制（Max Blocks / SM）**：
   每个 SM 的硬件块调度表槽位有限（记为 $B_{\max}$）：
   $$B_{\text{cap\_blk}} = B_{\max}$$

2. **最大驻留 Warp / 线程数限制（Max Warps / SM）**：
   每个 SM 的 Warp 上下文表容量为 $W_{\max}$：
   $$B_{\text{cap\_warp}} = \left\lfloor \frac{W_{\max}}{W_{\text{blk}}} \right\rfloor = \left\lfloor \frac{W_{\max}}{\lceil T_{\text{blk}} / 32 \rceil} \right\rfloor$$

3. **寄存器堆容量限制（Registers / SM）**：
   设每线程编译分配的 32-bit 寄存器数为 $r$（硬件上限通常为 $255$），SM 总 32-bit 寄存器数为 $R_{\max}$（主流架构均为 $65536$，划分为 4 个 Sub-partition 各 $16384$）。硬件按 **Warp 粒度与对齐单元**（通常为 $G_{\text{reg}} = 256$ 个寄存器/Warp）向上取整分配，故单个 Warp 消耗的寄存器为：
   $$R_{\text{warp}} = \left\lceil \frac{32 \cdot r}{G_{\text{reg}}} \right\rceil \cdot G_{\text{reg}}$$
   每个 Sub-partition（或整体 SM）可容纳的线程块上限（忽略跨子区微调时的基础公式）为：
   $$B_{\text{cap\_reg}} = \left\lfloor \frac{R_{\max}}{W_{\text{blk}} \cdot R_{\text{warp}}} \right\rfloor \approx \left\lfloor \frac{R_{\max}}{T_{\text{blk}} \cdot r} \right\rfloor$$
   *(注：在精确计算时，若一个 Block 的 Warp 平均分摊到 4 个 Sub-partition，还需确保每个 Sub-partition 分配的寄存器不超过 $R_{\max}/4 = 16384$。)*

4. **共享内存容量限制（Shared Memory / SM）**：
   设单块静态与动态共享内存总需求为 $M_{\text{blk}}$（硬件按粒度 $G_{\text{smem}}$，如 128 B 或 256 B 向上对齐），SM 配置的共享内存上限为 $M_{\max}$：
   $$B_{\text{cap\_smem}} = \begin{cases} \left\lfloor \dfrac{M_{\max}}{\lceil M_{\text{blk}} / G_{\text{smem}} \rceil \cdot G_{\text{smem}}} \right\rfloor & \text{if } M_{\text{blk}} > 0 \\ +\infty & \text{if } M_{\text{blk}} = 0 \end{cases}$$

### 4.2 典型 NVIDIA GPU 架构 SM 硬件参数对照表

| 硬件参数 | GTX 980 (Maxwell, 2014) | A100 (Ampere, 2020) | H100 (Hopper, 2022) |
| :--- | :--- | :--- | :--- |
| SM 数量 | 16 | 108 | 132 |
| Max Warps / SM ($W_{\max}$) | 64 (2048 线程) | 64 (2048 线程) | 64 (2048 线程) |
| Max Blocks / SM ($B_{\max}$) | 32 | 32 | 32 |
| 32-bit Registers / SM ($R_{\max}$) | 65,536 (256 KB) | 65,536 (256 KB) | 65,536 (256 KB) |
| Max Registers / Thread | 255 | 255 | 255 |
| Max Shared Memory / SM ($M_{\max}$) | 96 KB | 164 KB（片上 192 KB 统一 SRAM） | 228 KB（片上 256 KB 统一 SRAM） |
| 寄存器每线程零溢出阈值（100% 占用率） | $65536 / 2048 = 32$ 寄存器 | $65536 / 2048 = 32$ 寄存器 | $65536 / 2048 = 32$ 寄存器 |

> **关键数字记忆**：在所有 65,536 寄存器 / 2048 线程的 SM 架构上，只要每线程使用超过 **32 个 32-bit 寄存器**，理论占用率就必然跌破 100%；当每线程使用 64 个寄存器时，占用率上限直接腰斩至 **50%**（32 Warps / SM）。

<div class="callout takeaway" markdown="1">
**工程反直觉陷阱：占用率并非越高越好！**

根据排队论中的**利特尔法则（Little's Law）**，为了打满显存带宽 $B$（例如 H100 的 $3.35\text{ TB/s}$）并完全隐藏访存延迟 $L$（约 $400\text{ ns}$），全片在途（In-flight）字节数需满足：
$$\text{In-flight Bytes} = B \times L = 3.35 \times 10^{12}\text{ B/s} \times 400 \times 10^{-9}\text{ s} \approx 1.34\text{ MB}$$
均摊到 132 个 SM 上，每个 SM 仅需约 $10\text{ KB}$ 在途数据即可隐藏 HBM 延迟。在高性能 GEMM 核函数中，工程师常常**故意增加每线程寄存器用量（例如 $r = 128\text{–}255$，主动将占用率压低至 25% 甚至 12.5%）**，以换取更大的线程级寄存器分块（$V \times V$）与极高的指令级并行（ILP），从而使性能远超 100% 占用率的朴素实现。
</div>

---

## 五、访存系统的双重物理律：全局内存 32B Sector 合并 vs 共享内存 32-Bank 冲突

在一维卷积示例中，将输入支撑区搬入 `__shared__ float support[128+2]` 后，每个线程块的全局加载从 $3 \times 128 = 384$ 次骤降至 $130$ 次（降低 $2.95\times$）。然而，仅做“搬进共享内存”远远不够——程序员必须同时驾驭**全局内存的 Sector 合并律**与**共享内存的 Bank 无冲突律**。

![一维卷积（版本 1）：每个线程直接读取 3 个连续全局元素，相邻线程间存在大量重叠读；利用片上共享内存协作加载可将全局内存流量降低近 3 倍](/assets/images/05_cuda_programming_s36.png)

### 5.1 全局内存合并访问：32-Byte Sector 事务量化数学

现代 NVIDIA GPU 的 L1/L2 缓存行大小为 **128 字节**，但缓存行在硬件上细分为 **4 个独立的 32 字节扇区（32-Byte Sectors）**。内存控制器与 L2/DRAM 之间的实际传输粒度正是 **32 字节 Sector**。

当一个 Warp（32 个线程）同时执行一条 `float`（4 字节）加载指令 `val = A[addr(lane)]` 时，该 Warp 所需有效数据总量为 $32 \times 4 = 128$ 字节。硬件内存合并单元（Memory Coalescing Unit）会检查这 32 个地址落在了多少个**互不相同的 32-Byte 对齐扇区**内（记为 $N_{\text{sec}}$）：

$$\text{有效带宽利用率} = \frac{128\text{ B}}{N_{\text{sec}} \times 32\text{ B}} = \frac{4}{N_{\text{sec}}}$$

下表定量对比 4 种典型访存模式下的 Sector 事务数与总线效率：

| 访存模式 | 线程 `t` 访问的字节地址（`t=0..31`） | 跨越字节跨度 | 触发 32B Sector 数 $N_{\text{sec}}$ | 实际搬运字节 | 有效总线利用率 |
| :--- | :--- | :--- | :---: | :---: | :---: |
| **连续对齐（Stride = 1, 偏移 0）** | `base + 4*t`（`base % 128 == 0`） | `[0, 128)` | **4** | 128 B | **100%** |
| **连续错位（Stride = 1, 偏移 +4B）** | `base + 4*(t + 1)` | `[4, 132)` | **5**（头尾多跨 1 扇区） | 160 B | **80%** |
| **步长 2 访存（Stride = 2）** | `base + 8*t` | `[0, 256)` | **8** | 256 B | **50%** |
| **大步长/列主序（Stride $\ge 8$）** | `base + 32*t`（如按列读矩阵） | `[0, 1024)` | **32**（每线程独占 1 扇区） | 1024 B | **12.5%（浪费 $8\times$ 带宽！）** |

> **关键结论**：只要步长 $s \ge 8$（对于 4 字节 `float`，即相隔 $\ge 32$ 字节），每个线程的请求就落入不同的 32B Sector，硬件被迫搬运整整 **1024 字节**却只用其中 128 字节，HBM 有效带宽瞬间暴跌至峰值的 $1/8$。

### 5.2 共享内存 32-Bank 冲突数学推导与 `+1` Padding 完美修复

片上共享内存（Shared Memory）没有缓存行与扇区开销，它由 **32 个独立编址的 SRAM Bank** 并行组成，每个 Bank 宽度为 **4 字节（32-bit Word）**，连续的 32-bit 字以循环交错（Cyclic Interleaving）方式映射到 32 个 Bank 上：

$$\text{Bank}(\text{word\_idx}) = \text{word\_idx} \bmod 32 = \left\lfloor \frac{\text{byte\_addr}}{4} \right\rfloor \bmod 32$$

**冲突与广播硬件规则**：
1. **无冲突（1 周期）**：32 个 Lane 命中的 32 个字分属 32 个不同 Bank；
2. **多播/广播例外（Broadcast，1 周期无冲突）**：若多个 Lane 访问的是**同一个 Bank 里的同一个 32-bit 地址**，硬件通过片上广播电路在 **1 个周期**内直接把该字分发给所有请求者，**不产生冲突**；
3. **$k$-Way Bank 冲突（$k$ 周期串行化）**：若同一 Warp 中有 $k$ 个 Lane 访问**同一 Bank 内的不同地址**，该条共享内存指令被硬件拆分为 $k$ 次串行访问，延迟扩大 $k$ 倍、带宽跌至 $1/k$。

#### 通用步长冲突度定理（Stride-$s$ Conflict Theorem）

假设 Warp 内线程 `t`（$t \in \{0, 1, \dots, 31\}$）访问 32-bit 共享内存数组 `s[s * t]`，则两个不同线程 $t_1, t_2$ 落入同一 Bank 当且仅当：

$$s \cdot t_1 \equiv s \cdot t_2 \pmod{32} \iff s(t_1 - t_2) \equiv 0 \pmod{32}$$

由初等数论同余方程解的个数立得，对于任意正整数步长 $s$，冲突路数（串行化周期数）严格等于最大公约数：

$$C(s) = \gcd(s, 32)$$

由此立刻得到两条极具工程威力的推论：
- **任意奇数步长 $s$**（$s = 1, 3, 5, \dots, 33$）均有 $\gcd(s, 32) = 1$，**绝对零 Bank 冲突**！
- **2 的幂步长 $s = 2^m$**（$1 \le m \le 5$）具有最恶劣的 $2^m$-way 冲突；当 $s = 32$ 时，触发 **32-Way 灾难性全串行冲突**（吞吐量暴跌 $32\times$）！

#### 经典解法：`+1` Padding 消除 2D Tile 列访问冲突

在 2D 矩阵转置或分块 GEMM 中，常声明 `__shared__ float tile[32][32];`。按行写入 `tile[ty][tx]` 时（`tx` 为连续 Lane），步长为 1，零冲突；但在按列读取 `tile[tx][ty]` 时，相邻 Lane 的字偏移差为行宽 **32**，恰好撞上 $\gcd(32, 32) = 32$-way 冲突，所有 32 个线程全部挤进 `Bank ty`！

**只需将列宽增加 1 列**：`__shared__ float tile[32][33];`（多消耗仅 $1/32 \approx 3.1\%$ 的共享内存），此时按列访问 `tile[tx][ty]` 的相邻 Lane 线性字索引差变为 **33**：

$$\text{Bank}(\text{tile}[t][c]) = (33t + c) \bmod 32 = (t + c) \bmod 32$$

因为 $\gcd(33, 32) = 1$，当 $t$ 取遍 $0 \dots 31$ 时，$(t+c) \bmod 32$ 恰好双射遍历全部 32 个不同 Bank，冲突瞬间清零！

```text
未填充: float tile[32][32]                  +1 填充: float tile[32][33]
按列读取 tile[t][0] (t = 0..31):            按列读取 tile[t][0] (t = 0..31):

Row 0 : [B0 ] [B1 ] [B2 ] ... [B31]        Row 0 : [B0 ] [B1 ] [B2 ] ... [B31] [pad:B0]
Row 1 : [B0 ] [B1 ] [B2 ] ... [B31]        Row 1 : [B1 ] [B2 ] [B3 ] ... [B0 ] [pad:B1]
Row 2 : [B0 ] [B1 ] [B2 ] ... [B31]        Row 2 : [B2 ] [B3 ] [B4 ] ... [B1 ] [pad:B2]
  ...     ^                                  ...     ^
Row 31: [B0 ] [B1 ] [B2 ] ... [B31]        Row 31: [B31] [B0 ] [B1 ] ... [B30] [pad:B31]
          |                                          |
  全部 32 个线程撞死在 Bank 0 !               32 个线程完美分散在 B0, B1, B2, ..., B31 !
  ==> 32-Way Conflict (32 周期)              ==> Conflict-Free (1 周期, 32x 提速!)
```

---

## 六、深度实战一：两级分块 GEMM 与算术强度（Roofline）定量跃迁

对于 $N \times N$ 单精度浮点矩阵乘法 $C = A \times B$，总浮点计算量为 $2N^3\text{ FLOPs}$（$N^3$ 次乘法 + $N^3$ 次加法）。我们用**算术强度（Arithmetic Intensity, $\text{AI} = \text{FLOPs} / \text{Bytes}$）**量化讲义中三代实现的本质差异：

![朴素矩阵乘法实现（Strawman Matmul）：每线程计算一个输出元素导致总计 2N³ 次全局内存访问，算术强度仅 0.25 FLOP/Byte，完全锁死在 HBM 带宽墙之下](/assets/images/05_cuda_programming_s62.png)

| 优化层级 | 全局显存读取量（Bytes） | 全局显存算术强度 $\text{AI}_{\text{HBM}}$ | 共享内存读取量（Bytes） | 共享内存算术强度 $\text{AI}_{\text{SMEM}}$ | 典型参数算术强度（$L=128, V=8$） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **朴素版（1 元素/线程）** | $4 \times 2N^3 = 8N^3$ | $0.25\text{ FLOP/B}$ | $0$ | — | $0.25\text{ FLOP/B}$（纯访存瓶颈） |
| **优化 1：寄存器分块（$V \times V$）** | $4 \times \dfrac{2N^3}{V} = \dfrac{8N^3}{V}$ | $\dfrac{V}{4}\text{ FLOP/B}$ | $0$ | — | $2.0\text{ FLOP/B}$ |
| **优化 2：共享内存 $L\times L$ + 寄存器 $V\times V$** | $4 \times \dfrac{2N^3}{L} = \dfrac{8N^3}{L}$ | $\mathbf{\dfrac{L}{4}\text{ FLOP/B}}$ | $4 \times \dfrac{2N^3}{V} = \dfrac{8N^3}{V}$ | $\mathbf{\dfrac{V}{4}\text{ FLOP/B}}$ | HBM: **$32\text{ FLOP/B}$**<br>SMEM: **$2.0\text{ FLOP/B}$** |

> **为什么需要两个独立的旋钮 $L$ 和 $V$？**
> 一块 H100 的 FP32 Roofline 拐点（Ridge Point）约在 $20\text{ FLOP/B}$ 左右；增大块尺寸 $L$ 将全局显存压力压缩了 $L$ 倍，突破 HBM 带宽墙。但此时瓶颈转移到了片上共享内存带宽！如果不做寄存器外积分块（$V=1$），每 2 FLOPs 就要读 8B 共享内存，很快打满共享内存发射端口；引入 $V \times V$ 寄存器分块后，外积每次从共享内存读 $2V$ 个浮点数即可在寄存器里完成 $2V^2$ 次浮点计算，将共享内存流量再压缩 $V$ 倍！

### 6.1 修正版可运行两级分块 GEMM 核心实现（含协作加载与双屏障证明）

原讲义伪代码存在两处笔误（内层循环 `b[:]` 误写作读取 `sA` 而非 `sB`，以及协作加载处未展开）。下面给出工程级修正版本（为消除 `sA` 按列加载的 Bank 冲突，协作搬运时顺带将 $A$ 的分块转置存入 `sA[S][L]`）：

```cuda
// 假设 BLOCK_M = BLOCK_N = L, BLOCK_K = S, THREAD_TILE = V
// 线程块配置: dim3 block(L / V, L / V), 共 (L/V)^2 个线程
template <int L, int S, int V>
__global__ void gemm_tiled(const float* __restrict__ A,
                           const float* __restrict__ B,
                           float* __restrict__ C, int N) {
  // sA 存为 [S][L]（转置布局）或加 +1 padding，确保内层沿 L 方向连续无 Bank 冲突
  __shared__ float sA[S][L + 1];
  __shared__ float sB[S][L];

  float regC[V][V] = {0.0f};
  float regA[V], regB[V];

  const int bx = blockIdx.x, by = blockIdx.y;
  const int tx = threadIdx.x, ty = threadIdx.y;
  const int nthreads = blockDim.x * blockDim.y;
  const int tid = ty * blockDim.x + tx;

  for (int ko = 0; ko < N; ko += S) {
    // 1. 协作加载 A[by*L .. by*L+L-1, ko .. ko+S-1] -> 转置写入 sA[0..S-1][0..L-1]
    //    协作加载 B[ko .. ko+S-1, bx*L .. bx*L+L-1] -> 顺序写入 sB[0..S-1][0..L-1]
    for (int j = tid; j < L * S; j += nthreads) {
      int a_row = j / S;  // 0 .. L-1
      int a_col = j % S;  // 0 .. S-1
      sA[a_col][a_row] = A[(by * L + a_row) * N + (ko + a_col)];

      int b_row = j / L;  // 0 .. S-1
      int b_col = j % L;  // 0 .. L-1 (连续访问，100% 合并!)
      sB[b_row][b_col] = B[(ko + b_row) * N + (bx * L + b_col)];
    }

    // 屏障 1 (解决 RAW 写后读冒险)：确保所有线程完成当前 ko 分块写入，才允许计算读取
    __syncthreads();

    // 2. 寄存器级外积微内核（Micro-kernel）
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

    // 屏障 2 (解决 WAR 读后写冒险)：确保所有线程用完当前 sA/sB，才允许下一轮 ko 覆盖写入
    __syncthreads();
  }

  // 3. 将 V x V 寄存器累加结果写回全局内存 C
  for (int i = 0; i < V; ++i)
    for (int j = 0; j < V; ++j)
      C[(by * L + ty * V + i) * N + (bx * L + tx * V + j)] = regC[i][j];
}
```

**双 `__syncthreads()` 不可或缺的严谨数据冒险证明**：
- 若缺少**屏障 1**，跑得快的 Warp 会提前读取尚未被慢速 Warp 写入的 `sA`/`sB` 元素，触发 **RAW（Read-After-Write）冒险**，读到上一轮残余数据或未初始化垃圾值；
- 若缺少**屏障 2**，跑得快的 Warp 会提前进入下一轮 `ko + S` 迭代，覆写慢速 Warp 仍在读取的 `sA`/`sB` 槽位，触发 **WAR（Write-After-Read）冒险**！

---

## 七、深度实战二：并行归约的死锁根源与五级演进

### 7.1 为什么 CUDA 禁止全局跨块屏障？（数学死锁证明）

假设一颗 GPU 有 $P$ 个 SM，每个 SM 受硬件资源限制最多同时驻留 $B_{\text{active}}$ 个线程块，则全片同时在线的最大线程块数为 $P \cdot B_{\text{active}}$。现在用户启动了 $G > P \cdot B_{\text{active}}$ 个线程块（例如 $G = 8192$，而全片仅能常驻 256 个块）。

如果在核函数中存在一条全局屏障 `__syncgrid()`：
1. 最先上核的 $P \cdot B_{\text{active}}$ 个线程块运行到 `__syncgrid()` 处进入忙等，**不会退出，也不释放 SM 槽位**；
2. 剩余 $G - P \cdot B_{\text{active}}$ 个线程块永远排在硬件调度队列之外无法获得 SM 执行机会，也就**永远无法到达 `__syncgrid()`**；
3. 双方构成循环等待，**100% 确定性死锁**！

因此，CUDA 坚持“线程块无序独立执行”假设，通过**多次核函数调用（Kernel Decomposition）**在主机/命令队列层实现廉价的隐式全局屏障（*注：现代 CUDA 9+ 的 Cooperative Groups 若要启用 `grid.sync()`，也必须强制校验 $G \le P \cdot B_{\text{active}}$，以严格规避该死锁条件*）。

### 7.2 块内并行归约从朴素到极限的四代架构对比

| 演进版本 | 核心索引逻辑 | Warp 分支发散 | 共享内存 Bank 冲突度 | 遗留瓶颈与评价 |
| :--- | :--- | :--- | :--- | :--- |
| **V1 交错寻址 (`reduce0`)** | `if (tid % (2*s) == 0)`<br>`sdata[tid] += sdata[tid+s]` | **极严重**：每个 Warp 内奇偶线程交替停顿 | 无显著冲突，但 `%` 取模指令极慢 | 分支发散 + 整数除法/取模双重重创 |
| **V2 跨步索引 (`reduce1`)** | `idx = 2*s*tid;`<br>`if (idx < blockDim.x)`<br>`sdata[idx] += sdata[idx+s]` | **已消除**：活跃线程紧缩到前部连续 Warp | **极严重**：相邻线程索引步长为 $2s$，触发 $C(2s) = \gcd(2s, 32)$ 路冲突，在 $s=16$ 时达 **32-Way 冲突**！ | 拆东墙补西墙：消除了分支发散却引爆 Bank 冲突 |
| **V3 顺序寻址 (`reduce2`)** | `for (s=blockDim.x/2; s>0; s>>=1)`<br>`if (tid < s) sdata[tid] += sdata[tid+s]` | **已消除**（直到 $s < 32$ 仅剩最后一个 Warp） | **0 冲突**：相邻线程访问步长恒为 1（`tid` 与 `tid+s` 均连续） | 讲义收官黄金版本；唯一余隙是加载后半数线程立即闲置，且最后 5 轮仍有 `__syncthreads()` 开销 |
| **V4 生产极限版（First-Add + Warp Shuffle）** | 加载时先加两个全局元素；当 $s \le 16$ 时直接用 `__shfl_down_sync` 在寄存器内蝶形规约 | 仅最后一个 Warp 内自然折半 | **最后 32 元素零共享内存访问、零 `__syncthreads()`** | 工业界标准（如 CUB / PyTorch Softmax / LayerNorm 底层内核） |

---

## 八、工程精练与深度自测（含完整推导）

{% details 深度推导题 1：SM 占用率四重硬件边界精确计算与调优诊断 %}
**题目**：某 CUDA 核函数运行在 **NVIDIA A100**（单 SM 硬件规格：$W_{\max} = 64$ Warps，$B_{\max} = 32$ Blocks，$R_{\max} = 65536$ 个 32-bit 寄存器，寄存器分配粒度 $G_{\text{reg}} = 256$ 寄存器/Warp，配置最大共享内存 $M_{\max} = 164\text{ KB}$，共享内存分配粒度 $G_{\text{smem}} = 128\text{ B}$）。该核函数配置如下：
- 线程块维度：`dim3 block(16, 16, 1)`（即 $T_{\text{blk}} = 256$ 线程）；
- 编译器 `ptxas` 报告每线程使用 $r = 40$ 个 32-bit 寄存器；
- 每线程块申请动态共享内存 $M_{\text{blk}} = 48\text{ KB}$。

请回答：
1. 分别计算四个硬件约束下的单 SM 最大线程块数 $B_{\text{cap\_blk}}, B_{\text{cap\_warp}}, B_{\text{cap\_reg}}, B_{\text{cap\_smem}}$；
2. 该核函数的最终单 SM 活跃线程块数 $B_{\text{active}}$ 与理论占用率是多少？哪个硬件资源是当前瓶颈？
3. 若通过调整分块策略将共享内存降至 $32\text{ KB}$，占用率能提升到多少？此时新的瓶颈又是什么？

---

**完整推导解答**：

1. **前置量**：每块 Warp 数 $W_{\text{blk}} = 256 / 32 = 8\text{ Warps}$。

   - **约束 1（最大块数）**：
     $$B_{\text{cap\_blk}} = 32$$
   - **约束 2（最大 Warp 数）**：
     $$B_{\text{cap\_warp}} = \left\lfloor \frac{64}{8} \right\rfloor = 8$$
   - **约束 3（寄存器堆，含粒度对齐）**：
     单个 Warp 原始需 $32 \times 40 = 1280$ 个寄存器；由于 $1280 / 256 = 5$ 恰好整除，故 $R_{\text{warp}} = 1280$。单个线程块消耗 $8 \times 1280 = 10240$ 个寄存器（均摊到 4 个 Sub-partition，每子区 $2560$ 个寄存器 $\le 16384$）：
     $$B_{\text{cap\_reg}} = \left\lfloor \frac{65536}{10240} \right\rfloor = 6$$
   - **约束 4（共享内存）**：
     $48\text{ KB} = 49152\text{ B}$ 整除 $128\text{ B}$，A100 上限 $164\text{ KB}$：
     $$B_{\text{cap\_smem}} = \left\lfloor \frac{164\text{ KB}}{48\text{ KB}} \right\rfloor = 3$$

2. **最终占用率与当前瓶颈**：
   $$B_{\text{active}} = \min(32, 8, 6, 3) = \mathbf{3\text{ Blocks / SM}}$$
   活跃 Warp 数 $= 3 \times 8 = 24\text{ Warps}$，理论占用率为：
   $$\text{Occupancy} = \frac{24}{64} = \mathbf{37.5\%}$$
   当前核心瓶颈是 **共享内存容量（Shared Memory）**。

3. **共享内存降至 $32\text{ KB}$ 后的变化**：
   新共享内存约束：$B_{\text{cap\_smem}}' = \lfloor 164 / 32 \rfloor = 5$。此时：
   $$B_{\text{active}}' = \min(32, 8, 6, 5) = \mathbf{5\text{ Blocks / SM}}$$
   活跃 Warp 数跃升至 $5 \times 8 = 40\text{ Warps}$，理论占用率提升至 $40 / 64 = \mathbf{62.5\%}$。此时瓶颈仍是共享内存（$5 \times 32 = 160\text{ KB} \le 164\text{ KB}$，但第 6 块需 $192\text{ KB}$）；若进一步压缩至 $\le 27\text{ KB}$ 使 $B_{\text{cap\_smem}} \ge 6$，则瓶颈将立刻转移至**寄存器堆**（锁死在 6 Blocks = 48 Warps = $75\%$ 占用率，除非使用 `__launch_bounds__` 或算法简化将 $r$ 压至 $\le 32$）。
{% enddetails %}

{% details 深度推导题 2：全局 32B Sector 事务数与共享内存 Bank 冲突度联合诊断 %}
**题目**：考察以下朴素 2D 矩阵转置核函数（矩阵尺寸 $N = 1024$，行主序存储，`float` 占 4 字节，起始指针 128 字节对齐，线程块维度 `dim3 block(32, 32)`）：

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

请精确量化分析：
1. 在**版本 A** 中，同一 Warp 执行读 `in[y*N + x]` 和写 `out[x*N + y]` 分别触发多少个 32B 全局内存 Sector 事务？有效带宽利用率各是多少？
2. 在**版本 B** 中，全局读写分别触发多少个 Sector？共享内存写入 `tile[ty][tx]` 与读取 `tile[tx][ty]` 的 Bank 冲突路数各是多少？
3. 如何仅修改 1 个字符彻底消除版本 B 的所有硬件瓶颈？

---

**完整推导解答**：

1. **版本 A（全局内存分析）**：
   同一 Warp 内 `threadIdx.y` 固定，`threadIdx.x` 从 $0$ 连续变化到 $31$：
   - **读取 `in[y*N + x]`**：相邻 Lane 的元素偏移差为 1（4 字节），32 个线程连续覆盖 128 字节且 128B 对齐 $\implies$ **$N_{\text{sec}} = 4$ 个 32B Sector**，有效利用率 **100%**。
   - **写入 `out[x*N + y]`**：相邻 Lane 的元素偏移差为 $N = 1024$（即 $4096$ 字节 $\gg 32$ 字节），32 个线程写入 32 个完全分散的 32B Sector $\implies$ **$N_{\text{sec}} = 32$ 个 32B Sector**（1024B 传输仅 128B 有效），写带宽利用率暴跌至 **$12.5\%$**！

2. **版本 B（共享内存转置分析）**：
   - **全局读 `in[y*N + x]`** 与 **全局写 `out[oy*N + ox]`**：因为 `x` 和 `ox` 都以 `threadIdx.x` 为连续内维，全局读与全局写**全部实现 100% 合并**，各自仅需 **4 个 32B Sector**！
   - **共享内存写 `tile[ty][tx]`**：`ty` 固定，`tx` 连续步长为 1 $\implies \gcd(1, 32) = 1$，**零 Bank 冲突（1 周期）**。
   - **共享内存读 `tile[tx][ty]`**：`ty` 固定，`tx` 变化步长为行宽 32 $\implies \gcd(32, 32) = \mathbf{32\text{-Way Bank 冲突}}$（32 个线程全部碰撞在 `Bank ty`，耗时 32 周期）。

3. **一字修复**：
   将 `__shared__ float tile[32][32];` 改为 `__shared__ float tile[32][33];`。此时：
   - 全局读写依然保持 4 个 Sector（100% 合并）；
   - `tile[ty][tx]` 行写步长仍为 1（0 冲突）；
   - `tile[tx][ty]` 列读步长变为 33，$\gcd(33, 32) = 1$（**0 冲突，1 周期完成**），转置核函数即可逼近 GPU HBM 峰值拷贝带宽（实测常达 85%–90%+）。
{% enddetails %}

{% details 深度推导题 3：并行归约的致命同步死锁 Bug 与 Warp Shuffle 终极优化 %}
**题目**：某开发者试图在顺序寻址并行归约中“减少同步开销”，写出了如下代码：

```cuda
// 存在致命 Bug 的代码！
for (unsigned int s = blockDim.x / 2; s > 0; s >>= 1) {
  if (threadIdx.x < s) {
    sdata[threadIdx.x] += sdata[threadIdx.x + s];
    __syncthreads();  // <-- 注意此处位置！
  }
}
```

请回答：
1. 为什么上述代码会在运行时**必然死锁（挂起 / Timeout）**？
2. 当归约循环收缩至 `s <= 16`（仅剩 Warp 0 的 32 个线程）时，如何利用现代 CUDA Warp Shuffle 指令 `__shfl_down_sync` 彻底消除共享内存访问与 `__syncthreads()` 开销？请写出完整代码。

---

**完整推导解答**：

1. **死锁根源分析**：
   `__syncthreads()` 的硬件语义是：**等待整个线程块内的全部 `blockDim.x` 个线程都到达同一条屏障指令 PC**。
   在上述代码中，`__syncthreads()` 被放进了条件分支 `if (threadIdx.x < s)` 内部！在第一轮（`s = blockDim.x / 2`）中，后半部分线程（`threadIdx.x >= s`）直接跳过了 `if` 块并执行完毕循环体，**永远不会到达该 `__syncthreads()`**；而前半部分线程永久阻塞在屏障处等待后半部分线程到来，导致线程块死锁、GPU 核函数永久挂起。
   **黄金铁律**：`__syncthreads()` 必须位于对块内所有线程**求值一致（Uniform Control Flow）**的路径上，绝不可放入导致块内线程分叉的条件分支内！

2. **Warp Shuffle 终极优化实现**：
   当 `s > 32` 时，使用顺序寻址共享内存归约（`__syncthreads()` 置于 `if` 之外）；当剩下最后 32 个元素时，只需让 Warp 0 的 32 个线程将 `sdata[0..31]` 读入各自私有寄存器 `val`，随后通过 `__shfl_down_sync(0xffffffff, val, offset)` 直接经片上寄存器交叉网络交换数据，**无需任何共享内存读写，也不再需要 `__syncthreads()`**：

```cuda
__device__ __forceinline__ float warpReduceSum(float val) {
  // 0xffffffff 表示参与交换的 32 通道全活跃掩码（兼容 Volta+ ITS）
  for (int offset = 16; offset > 0; offset >>= 1) {
    val += __shfl_down_sync(0xffffffff, val, offset);
  }
  return val;
}

__global__ void reduce_optimal(const float* __restrict__ g_idata,
                               float* __restrict__ g_odata, int N) {
  extern __shared__ float sdata[];
  unsigned int tid = threadIdx.x;
  unsigned int idx = blockIdx.x * (blockDim.x * 2) + tid;

  // First-Add-During-Load：加载阶段先合并两个元素，消除第一轮闲置的一半线程
  float sum = 0.0f;
  if (idx < N) sum += g_idata[idx];
  if (idx + blockDim.x < N) sum += g_idata[idx + blockDim.x];
  sdata[tid] = sum;
  __syncthreads();

  // 块内顺序寻址归约至 32 个元素（零分支发散、零 Bank 冲突）
  for (unsigned int s = blockDim.x / 2; s >= 32; s >>= 1) {
    if (tid < s) {
      sdata[tid] += sdata[tid + s];
    }
    __syncthreads();
  }

  // 最后 32 个元素完全在 Warp 0 的寄存器堆内用 Shuffle 蝶形归约完成
  if (tid < 32) {
    float val = sdata[tid];
    val = warpReduceSum(val);
    if (tid == 0) g_odata[blockIdx.x] = val;
  }
}
```
该实现将最后 5 轮归约（$s = 16, 8, 4, 2, 1$）从 5 次“共享内存读 + 加 + 写 + 块级屏障”精简为 5 条单周期级片上寄存器 Shuffle + 加法指令，吞吐量几乎贴近 GPU 全局内存只读带宽物理上限。
{% enddetails %}
