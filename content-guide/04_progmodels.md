上一讲（Lecture 03）我们已经自底向上搭建了现代多核处理器的三大硬件并行引擎——**多核、SIMD 向量单元与硬件多线程（SMT）**；而本讲（Lecture 04）的核心使命，是建立贯穿整个 CMU 15-418 课程的方法论底座：**严格解耦“编程抽象（Programming Abstraction）”与“底层软硬件实现（HW/SW Implementation）”**。无论是单核内的 ISPC SPMD-on-SIMD、节点内的共享地址空间（Pthreads/OpenMP/NUMA）、跨节点的显式消息传递（MPI），还是高度结构化的数据并行/流模型，高性能并行工程师的核心竞争力都在于：**在正确的硬件尺度选择恰当的抽象，并在性能调优时精准穿透抽象层、推演到底层微架构与互连事务**。

<div class="callout" markdown="1">
**本讲在全课程体系中的定位（Learning Map）**

- **承接 Lecture 03**：将硬件级的 SIMD 向量通道、多核与 SMT 上下文，映射为软件可见的编程原语（ISPC Gang / `task`、Pthreads、OpenMP、MPI）。
- **开启 Lecture 05–08**：为后续 GPU/CUDA 混合模型（数据并行 + 块内共享内存）、并行分解四步法（Decomposition/Assignment/Orchestration/Mapping）以及局部性与缓存一致性剖析奠定抽象框架。
- **核心判断准则——抽象距离（Abstraction Distance）**：抽象层级越高，代码越简洁、可移植性越强，但隐藏的硬件代价越多；抽象层级越低，性能越可预测，但开发与迁移成本越高。
</div>

---

## 1. 全栈全景：抽象到硬件的垂直映射图

并行系统不是“语言直接驱动晶体管”，而是由**编程抽象 → 语言/库接口 → 编译器/并行运行时 → 操作系统/内核驱动 → ISA/硬件接口 → 物理微架构与互连网络**逐层下降（Lowering）构成。下面将本讲涉及的四种并行模型统一映射到同一张硬件资源视图上：

```text
+=========================================================================================+
|  [编程抽象层]  ISPC (SPMD+Task)   共享地址空间 (Pthreads/OMP)   消息传递 (MPI)   流/数据并行 |
|  核心原语      foreach/uniform/   load/store, mutex/barrier   MPI_Send/Recv   map/gather/ |
|               reduce_add/launch   #pragma omp parallel for    AllReduce/RMA   scatter/fuse|
+=========================================================================================+
         |                           |                           |                   |
         v                           v                           v                   v
+-----------------------------------------------------------------------------------------+
|  [编译与运行时层]                                                                         |
|  · ISPC/LLVM: foreach -> 向量化    · pthread/libgomp: 线程池    · OpenMPI/MPICH:   · 流/核 |
|    + 分支掩码化 + task 队列        · 页分配策略 (First-Touch)    短消息 Eager /    编译器: |
|                                                                 大消息 RDMA       全局融合 |
+-----------------------------------------------------------------------------------------+
         |                           |                           |                   |
         v                           v                           v                   v
+-----------------------------------------------------------------------------------------+
|  [OS / 内核与驱动层]                                                                      |
|  · 虚拟内存页表 + NUMA 绑核        · OS 线程调度 -> 硬件 SMT     · Verbs/libfabric · GPU/CPU|
|    (numactl / sched_setaffinity)    上下文映射与时间片抢占        内核旁路注册 MR    运行时  |
+=========================================================================================+
         |                           |                           |                   |
         v                           v                           v                   v
+=========================================================================================+
|  [硬件执行与互连层]                                                                       |
|  1. 单核内部:  标量 Exec1 + 8/16宽 SIMD Exec2 (YMM/ZMM) + 2-way SMT 上下文 + L1/L2 Cache  |
|  2. 片上/节点: Ring/Mesh/Crossbar 共享 L3 + 双路/多 APU 缓存一致互连 (UPI / Infinity Fabric)|
|  3. 集群尺度:  PCIe/CXL -> 高速网卡 DMA 引擎 (Slingshot / InfiniBand) -> Dragonfly/Fat-Tree |
+=========================================================================================+
```

对照课件回顾图可以看到，**ISPC 的 Gang 抽象只消耗单核内部的 SIMD Exec 2 向量宽度**，而 **Pthreads / OpenMP / ISPC `task`** 则由操作系统或线程池进一步映射到多个物理核心与 SMT 执行上下文上：

![Slide 59 硬件底座：四核 8 宽 SIMD 处理器——每个核心含 1 套取指译码单元与 8 宽向量通道，单核每周期通过共享指令流并行推进 8 个独立迭代](/assets/images/04_progmodels_s59.png)

![Slide 62 完整多核芯片拓扑：4 核 ×（2 套取指译码 + 标量 Exec 1 + 8 宽 SIMD Exec 2 + 2 套 SMT 上下文 + 私有 L1/L2），经片上互连共享 L3 与 DRAM 控制器——单芯片瞬时活跃执行上下文上限为 8 条硬件线程](/assets/images/04_progmodels_s62.png)

---

## 2. 四大并行编程模型系统级对比矩阵

在架构设计与性能诊断中，必须能够迅速对照四种模型的通信机制、同步语义、硬件亲和性与典型性能陷阱：

| 对比维度 | ISPC（SPMD-on-SIMD + `task`） | 共享地址空间（Pthreads / OpenMP） | 消息传递（MPI） | 数据并行 / 流模型（Strict Stream / CUDA 风格） |
| :--- | :--- | :--- | :--- | :--- |
| **核心计算抽象** | Gang（SIMD 锁步逻辑实例组）+ `task`（多核并发任务） | 独立控制流线程（Thread），共享统一虚拟地址空间 | 独立进程（Rank），各自拥有完全隔离的私有地址空间 | `map(kernel, collection)`，对集合元素施加无副作用算子 |
| **通信机制** | Gang 内：跨通道原语（`reduce_add`, `shuffle`, `broadcast`）；跨 Gang：共享内存 | **隐式通信**：普通 Load/Store 读写共享变量，硬件缓存一致性协议暗中传输缓存行 | **显式通信**：点对点 `Send`/`Recv` 与集合通信 `AllReduce`/`Allgather`，源码中清晰可见 | 严格流模型：仅通过显式流连接、Gather/Scatter 与归约通信；CUDA 放宽为块内 Shared Memory |
| **同步机制** | Gang 内指令级隐式锁步（`foreach` 末尾隐式汇聚）；跨 `task` 用 `sync` 屏障 | 显式共享同步原语：Mutex、Spinlock、Condition Variable、Barrier、原子操作 | 消息本身兼具同步语义（阻塞 `Recv` / Rendezvous 握手）+ `MPI_Barrier` | `map`/Kernel 边界隐式全局同步；迭代间无细粒度互斥锁（CUDA 在块内提供 `__syncthreads()`） |
| **典型硬件目标** | 单核宽 SIMD（SSE4/AVX2/AVX-512/NEON）+ 节点内多核 CPU | 单节点 SMP/NUMA 多核服务器、共享 HBM3 的多 APU 节点（如 MI300A） | 分布式内存集群、大规模超算（InfiniBand / Slingshot Dragonfly） | 向量机、GPU SIMT 阵列、AI 加速器（NPU/TPU）及编译器自动融合管线 |
| **抽象距离** | **中低**：`uniform`/`varying` 显式暴露向量与标量边界 | **中等**：语法最接近串行，但隐藏了缓存一致性流量与 NUMA 拓扑跳数 | **低（通信侧）**：强迫显式数据划分与打包，通信开销高度透明 | **高（严格流）/ 中（CUDA）**：强结构约束释放编译器融合与预取，但受限于算子表达力 |
| **核心性能陷阱** | 1. 分块索引退化为 `vgatherdps`；<br>2. `varying` 分支发散拉低 SIMD 利用率；<br>3. 忘记用 `task` 导致只跑 1 个核 | 1. 伪共享（False Sharing）引发缓存行乒乓；<br>2. 远程 NUMA 访存延迟翻倍且不可见；<br>3. 锁竞争与原子指令串行化 | 1. 细粒度高频小消息受限于网络延迟 $\alpha$；<br>2. 阻塞收发序不当引发死锁；<br>3. 同步负载不均衡导致长尾等待 | 1. 隐式索引模型（如 ISPC `shift_negative`）引发非确定性写竞争；<br>2. 严格流模型算子缺失（“再多一个算子”困境）；<br>3. 不规则 Gather/Scatter 带宽暴跌 |

---

## 3. 深度剖析 I：ISPC 编译器如何将 `foreach` 与 `varying` 分支降级为 AVX2 掩码向量指令

ISPC 的魔力在于：**程序员用“多条逻辑线程并发执行”的 SPMD 思维写代码，而底层由基于 LLVM 的 ISPC 编译器将其完全静态降级（Lowering）为单核上的 SIMD 向量汇编**。下面逐步拆解关键语法的底层代码生成机制。

### 3.1 `uniform` vs `varying`：寄存器分配与类型系统

在目标架构为 AVX2（$W = \text{programCount} = 8$，单精度浮点 256-bit YMM 寄存器）时：
- **`uniform` 变量**（如 `uniform int N, j, denom, sign`）：在 LLVM IR 中直接表示为普通标量类型 `i32` / `float`，分配到通用标量寄存器（`eax`/`r8d`）或单元素 `xmm` 寄存器。循环计数、步长递增、分支跳转均只需 1 条标量指令。
- **`varying` 变量**（默认类型，如 `idx`, `value`, `numer`）：在 LLVM IR 中直接扩宽为向量类型 `<8 x i32>` / `<8 x float>`，分配到 256-bit `ymm0`–`ymm15` 寄存器。每个向量通道（Lane $k \in \{0,\dots,7\}$）承载 `programIndex == k` 那个逻辑程序实例的私有状态。

这也是为什么 `sumall1` 中 `uniform float sum; sum += x[i];` 在编译期直接报错：**你不能把 8 个不同通道构成的 `<8 x float>` 向量直接加到 1 个标量 `float` 上，除非显式声明归约语义 `reduce_add()`**。

### 3.2 `foreach (i = 0 ... N)` 的降级：向量条带化与尾掩码（Tail Masking）

对于 `foreach (i = 0 ... N)`，ISPC 编译器将其自动改写为两段结构（假设 $W = 8$）：

1. **主循环（Full-Mask Fast Path）**：以步长 $W=8$ 推进 `i_base = 0, 8, 16, ..., N_aligned - 8`，其中 $N_{\text{aligned}} = \lfloor N / 8 \rfloor \times 8$。此时 8 条通道的索引向量恒为：
   $$\mathbf{idx} = \langle i_{\text{base}},\, i_{\text{base}}+1,\, \dots,\, i_{\text{base}}+7 \rangle$$
   编译器识别出该地址偏移是步长为 1 的连续仿射表达式（`base + 4 * lane`），因此直接发射单条连续向量加载指令 `vmovups ymm0, [rdi + rax*4]`（32 字节，仅触及 1 个或跨边界时最多 2 个 64B 缓存行，L1 命中延迟约 4–5 周期，吞吐高达 2 条/周期）。
2. **尾部循环（Tail Path，当 $N \bmod 8 \neq 0$ 时）**：为剩余的 $r = N \bmod 8$ 个元素构造编译期/运行期尾掩码：
   $$m_k = \mathbb{I}(i_{\text{base}} + k < N), \quad k \in \{0, \dots, 7\}$$
   使用带掩码加载/存储指令（AVX2 中为 `vmaskmovps`，AVX-512 中为 `vmovups zmm0 {k1}{z}, [mem]`），保证越界通道不会触发非法访存段错误（Segmentation Fault），也不会污染目标内存。

**为什么分块分配（Blocked Assignment）性能会暴跌？**
在分块分配中，`start = programIndex * count`，第 `i` 步的 8 个地址为：
$$\text{addr}_k = x + 4 \cdot (k \cdot \text{count} + i), \quad k = 0, 1, \dots, 7$$
只要 $\text{count} \ge 16$（即跨步 $\ge 64\text{ B}$），同一时刻 8 个通道读取的 8 个 `float` 会落在 **8 个完全不同的 64B 缓存行** 上！编译器被迫生成 AVX2 `vgatherdps ymm1, [rdi + ymm0*4], ymm2`：
- 硬件需依次向 L1D 缓存端口拆分成多条微操作（$\mu\text{ops}$）执行 8 次地址翻译与标签查找；
- 相比 `vmovups` 的 1–2 个缓存行访问，缓存端口压力放大 $4\times$–$8\times$，且 `vgatherdps` 吞吐延迟远高于连续加载；
- 若在不支持硬件 Gather 的旧 SSE4 CPU 上，编译器甚至必须退化为 8 次标量加载加向量拼接（`vpinsrd`/`vinsertf128`）。

### 3.3 `varying` 条件分支的降级：执行掩码栈与短路优化

以 Slide 45 的 `absolute_value` 为例：

```c
foreach (i = 0 ... N) {
    if (x[i] < 0)
        y[i] = -x[i];
    else
        y[i] = x[i];
}
```

由于 `x[i] < 0` 的结果在不同 Lane 上可能不同（属于 `varying bool`），单条指令流无法让某些 Lane 跳转到 `then` 而另一些 Lane 跳转到 `else`。ISPC 编译器在 LLVM IR 中维护一个隐式的**当前活跃执行掩码 `__mask`**（`<8 x i32>`，全 1 为活跃，全 0 为屏蔽），将上述 `if-else` 降级为以下步骤：

```text
Step 1: 计算条件掩码
    vmovups   ymm0, [x + rax*4]        ; 加载 8 个 x[i]
    vxorps    ymm1, ymm1, ymm1         ; ymm1 = 0.0f
    vcmpltps  ymm2, ymm0, ymm1         ; cond_mask = (x[i] < 0) ? 0xFFFFFFFF : 0x00000000
    vpand     ymm3, ymm2, __mask       ; then_mask = __mask & cond_mask
    vpandn    ymm4, ymm2, __mask       ; else_mask = __mask & (~cond_mask)

Step 2: 两条路径按掩码合并执行（无分支发散跳转 / 或带一致短路检查）
    ; 若 then/else 仅含纯算术且无副作用内存写，LLVM 直接用混合指令 (Branchless Blending)：
    vpxor     ymm5, ymm0, [SIGN_BIT]   ; ymm5 = -x[i]  (翻转 IEEE-754 符号位)
    vblendvps ymm6, ymm0, ymm5, ymm3   ; 若 then_mask 最高位为 1 选 ymm5，否则选 ymm0
    vmovups   [y + rax*4], ymm6        ; 写回 8 个 y[i]
```

当 `then` 或 `else` 分支体非常复杂（例如包含多层循环、函数调用或可能越界的内存访问）时，编译器不能简单无条件执行两边，而是插入**一致性短路检查（Coherence Check）**：

```text
    vmovmskps eax, ymm3                ; 将 8 个通道的符号位压缩成 8-bit 标量位图
    test      eax, eax                 ; 是否所有通道的 then_mask 都为 0？
    jz        .L_skip_then             ; 若全为 0，直接跳过整个 then 分支！
    ; ... 在活跃掩码 = then_mask 下执行 then 分支（带掩码访存 vmaskmovps） ...
.L_skip_then:
    vmovmskps eax, ymm4
    test      eax, eax
    jz        .L_skip_else             ; 若所有通道都走了 then，直接跳过 else！
    ; ... 在活跃掩码 = else_mask 下执行 else 分支 ...
.L_skip_else:
```

由此可直接推导**SIMD 分支发散（Control Divergence）的性能损失模型**：
- 若 8 条通道全部走同一分支（Coherent），短路跳转生效，总耗时仅为 $T_{\text{cond}} + T_{\text{taken}}$；
- 若 8 条通道中**哪怕只有 1 条走 `then`、7 条走 `else`**（Divergent），两条分支体都必须串行执行一遍，总耗时变为：
  $$T_{\text{divergent}} = T_{\text{cond}} + T_{\text{then}} + T_{\text{else}}$$
- 对于包含 $k$ 个活跃通道的发散路径，该段代码的实际 SIMD 通道利用率骤降至：
  $$\eta_{\text{SIMD}} = \frac{k_{\text{then}} \cdot T_{\text{then}} + k_{\text{else}} \cdot T_{\text{else}}}{W \cdot (T_{\text{then}} + T_{\text{else}})} \le \frac{1}{2} \quad (\text{当 } T_{\text{then}} \approx T_{\text{else}} \text{ 且发散发生时})$$

### 3.4 `reduce_add(partial)` 与多核 `task` 的底层实现

- **水平归约（Horizontal Reduction）**：Slide 18 用栈数组 `tmp[8]` 展示语义等价性，实际 ISPC 编译器会直接把 `reduce_add(partial)` 降级为 $\log_2 W = 3$ 步寄存器内树形归约，完全避免经过 L1 栈内存：
  1. `vextractf128 xmm1, ymm0, 1` → 拆分高 128-bit `[p4, p5, p6, p7]` 与低 128-bit `[p0, p1, p2, p3]`；
  2. `vaddps xmm0, xmm0, xmm1` → `[p0+p4, p1+p5, p2+p6, p3+p7]`；
  3. 两次 `vhaddps`（或 `vmovshdup` + `vaddps` + `vmovhlps` + `vaddss`）→ 在 `xmm0[0]` 得到标量 `uniform float sum`。
- **跨多核并行（`task` / `launch`）**：ISPC 的 Gang 始终绑定单核 SIMD。要吃满 4 核 8 宽 CPU（$4 \times 8 = 32$ 路数据并行），需在 ISPC 中定义 `task void sinx_task(...)`，并在主导出函数里用 `launch[numTasks] sinx_task(...)` 将任务推入轻量级多线程运行时（如 TBB / OpenMP / pthread 任务队列），最后用 `sync;` 等待所有多核任务完成。

<div class="callout" markdown="1">
**工程实战检查清单：写好 ISPC 的三条铁律**

1. **尽可能标注 `uniform`**：循环边界、步长、数组基址与常量系数加 `uniform`，让编译器将其分配到标量寄存器与标量 ALU，既省宝贵的 `ymm` 寄存器，又允许与 SIMD 指令超标量双发射（对照 Slide 62 的 `Exec 1` + `SIMD Exec 2`）。
2. **坚持使用 `foreach` 保证单位步长（Unit-Stride）访存**：让编译器生成 `vmovups` 而非 `vgatherdps`；遇到 AoS（Array of Structures）内存布局时，优先重构为 SoA（Structure of Arrays）以消除跨步 Gather。
3. **Gang 负责单核 SIMD，`task` 负责跨核扩展**：只写 `foreach` 永远只能跑满 1 个物理核；多核加速必须显式配合 `launch` 任务切分或外层 OpenMP/pthread 线程调度。
</div>

---

## 4. 深度剖析 II：NUMA 隐式缓存一致性加载 vs. MPI 显式零拷贝 RDMA 传输

理解“共享地址空间”与“消息传递”的本质差异，不能停留在“有无共享变量”的语法层面，必须深入对比两者的**底层硬件数据通路与延迟/带宽行为**。

### 4.1 硬件事务通路对比

```text
[路径 A：NUMA 隐式缓存一致性 Load（如双路 CPU 跨 QPI/UPI 或多 APU 跨 Infinity Fabric）]
CPU Core 5 执行普通指令:  mov eax, [addr_X]     <-- 源码中完全看不出远程通信！
    |
    v
Core 5 L1/L2 Miss -> Socket 1 L3 Miss -> 请求路由至 Socket 0 Home Agent (地址归属目录)
    |                                        |
    |  (跨越芯片间高速一致互连 UPI / xGMI3)    v
    |<--- 返回 64B Cache Line (含 S/E 状态) -- Socket 0 目录检查：若 Core 1 脏写则先触发介入回写，
    v                                         否则从 Socket 0 本地 DRAM/HBM 读取 64 字节
Core 5 填充本地 L1/L2/L3，完成 mov 指令（延迟从 ~70 ns 本地 DRAM 飙升至 ~140-200 ns 远程 NUMA）

------------------------------------------------------------------------------------------

[路径 B：MPI 显式零拷贝 RDMA 传输（如 InfiniBand / Slingshot 集群节点间通信）]
节点 A 调用 MPI_Send(buf, B, ..., dst=B)   |   节点 B 调用 MPI_Recv(dst_buf, B, ..., src=A)
    |                                      |       |
    |  (1) 预先通过 ibv_reg_mr 固定物理页并注册给网卡，获取远程访问键 rkey
    |  (2) Rendezvous 握手：交换虚拟地址与 rkey（源码中通信边界完全显式！）
    v                                      |       v
节点 A 网卡 DMA 引擎直接经 PCIe 读取 DRAM   |   节点 B 网卡经 PCIe 直接 DMA 写入目标 DRAM
    +====== 高速网络 (Dragonfly / IB) ====>+   (全程零 CPU 拷贝、内核旁路、无 OS 缓存行一致性流量)
```

从微架构和网络传输公式可以清晰看出两者的工程权衡：

1. **传输粒度与元数据开销**：
   - **NUMA 隐式加载**以 **64 字节缓存行（Cache Line）** 为原子传输单元。如果程序只读取远程结构体的 4 字节字段，互连仍搬运 64 字节；更致命的是，如果远程数据被频繁细粒度修改，缓存一致性协议（Directory/Snooping）会产生大量失效（Invalidation）与监听流量，严重挤占跨 Socket 互连带宽。
   - **MPI RDMA 传输**通常以 **KB–MB 级大块连续缓冲区** 为单元，单次传输耗时服从 **Hockney 延迟-带宽模型**：
     $$T_{\text{MPI}}(B) = \alpha + \frac{B}{\beta}$$
     其中 $\alpha$ 为端到端软件+网络启动延迟（现代 InfiniBand/Slingshot RDMA 约 $1\text{–}3\,\mu\text{s}$），$\beta$ 为有效链路带宽（例如单端口 200 Gb/s Slingshot 理论 $25\text{ GB/s}$）。当消息体 $B$ 足够大时，启动延迟 $\alpha$ 被完全摊薄，吞吐逼近物理链路极限，且 **CPU 计算可与网卡 DMA 异步重叠**（`MPI_Isend` / `MPI_Irecv`）。
2. **代码可见性与扩展边界**：
   - 在共享地址空间中，`a[i]` 与 `b[i]` 在 C++ 语法上毫无区别，但一个可能命中本地 L1（~1 ns），另一个可能跨越两跳互连触发远程 NUMA + 脏缓存介入（~200 ns），性能悬殊 200 倍却**隐蔽于源码之下**。
   - 在现代超算如 **LLNL El Capitan** 中，硬件设计师将这一边界划在了“节点内外”：节点内 4 颗 MI300A APU 之间通过 **$2 \times 64\text{ GB/s/方向}$ 的 xGMI3（AMD Infinity Fabric）** 构建缓存一致性统一地址空间（总计 512 GB HBM3），而跨 11,424 个节点则通过 **4 × 200 Gb/s Slingshot NIC + Dragonfly 拓扑** 走显式消息传递！

![Slide 36 深度解析：LLNL El Capitan 的两级通信边界——节点内 4 颗 MI300A 通过全互连 xGMI3 构成统一缓存一致 NUMA 域，节点间则通过双口 Cassini 200G Slingshot 网卡接入高可扩展 Dragonfly 网络](/assets/images/04_progmodels_s36.png)

![Slide 40 深度解析：消息传递硬件的成本与扩展优势——IBM Blue Gene/P 与商用 InfiniBand 集群无需维护跨全系统的硬件缓存一致性目录，即可线性扩展至数万节点](/assets/images/04_progmodels_s40.png)

### 4.2 穿透“模糊对应关系”：跨层模拟的真实代价

Slide 41 指出“编程模型与硬件机器的对应关系是模糊的”，工程中两种跨层实现的真实性能差异极大：

- **在共享内存机器上跑 MPI（极高效、常态化）**：现代 MPI 库（如 OpenMPI / MPICH）检测到通信双方位于同一物理节点时，自动绕过网卡，改用共享内存环形队列（双拷贝）或 Linux 内核 `process_vm_readv` / **CMA / XPMEM（单拷贝零中转）** 完成消息传递。既享受了 MPI 强结构化避免隐式竞争的好处，又获得了节点内内存带宽。
- **在分布式集群上跑软件共享内存（Software DSM，低效、罕见）**：依靠操作系统虚拟内存页表（典型页大小 **4 KB**）捕获远程访存缺页异常。不仅单次缺页中断 + 网络 RTT 延迟高达数十微秒，而且由于一致性追踪粒度是 **4 KB 整页** 而非 64 B 缓存行，两个节点修改同一 4 KB 页内完全不相关的两个变量也会引发灾难性的**页级伪共享（Page-Level False Sharing）**，导致页面在节点间反复乒乓迁移。

---

## 5. 深度剖析 III：数据并行的确定性、算子融合收益与 Gather/Scatter 硬件代价

### 5.1 为什么严格流模型能做“自动算子融合”，而命令式循环很难？

考察 Slide 49 中的两级流管线 `foo(input, tmp); bar(tmp, output);`（数组长度 $N$，元素为 4 字节 `float`）：

- **未融合执行（两个独立 Kernel）**：
  1. `foo` 从片外 DRAM 读取 `input`（$4N\text{ B}$），将结果 `tmp` 写回 DRAM（$4N\text{ B}$）；
  2. `bar` 从 DRAM 读取 `tmp`（$4N\text{ B}$），将最终结果 `output` 写回 DRAM（$4N\text{ B}$）。
  - 总片外访存流量：
    $$M_{\text{unfused}} = 4N + 4N + 4N + 4N = 16N\text{ Bytes}$$
- **流编译器融合执行（`output[i] = bar(foo(input[i]))`）**：
  - `tmp[i]` 仅在寄存器中短暂存活即被 `bar` 消费，**完全消除对片外 DRAM 的写回与重读**！
  - 总片外访存流量：
    $$M_{\text{fused}} = 4N + 4N = 8N\text{ Bytes}$$
  - 若 `foo` 和 `bar` 合计每个元素执行 $F$ 次浮点运算，则算术强度（Arithmetic Intensity）直接翻倍：
    $$\text{AI}_{\text{fused}} = \frac{F \cdot N}{8N} = 2 \cdot \frac{F \cdot N}{16N} = 2 \cdot \text{AI}_{\text{unfused}}$$

对于访存受限（Memory-Bound）的深度学习逐元素算子（如 LayerNorm + GeLU + Dropout，或现代编译器框架 Halide / TVM / Triton / PyTorch `torch.compile`），**算子融合直接带来近 $2\times$ 乃至更高的端到端加速**。之所以严格流编译器敢放手做全局融合，正是因为流核函数保证**无副作用、无任意指针别名（Aliasing）且无跨迭代写冲突**（反观 ISPC 的 `shift_negative` 因为允许任意 `y[i-1]` 索引写入，不仅引发非确定性数据竞争，也阻断了静态安全融合）。

### 5.2 Gather 与 Scatter 的硬件代价本质

为什么 AVX2（2013）引入了硬件 `vgatherdps` 却没有引入硬件 SIMD Scatter，直到 AVX-512 才补齐 `vscatterdps`？

1. **Gather 的只读无冲突特性**：如 Slide 52 所示，索引向量 `R0 = [3, 12, 4, 9, 9, 15, 13, 0]` 中索引 `9` 出现了两次。对于 Gather（只读），两个通道都读取 `mem_base[9]` 不会产生任何语义冲突，硬件只需分发地址并收集返回值。
2. **Scatter 的写后写（WAW）语义冲突**：若将同一索引向量 `R0` 用于 Scatter 写回，Lane 3 与 Lane 4 都要写入 `mem_base[9]`！按顺序循环语义，高通道（Lane 4）必须覆盖低通道（Lane 3）的写入值；硬件必须内置冲突检测逻辑（例如 AVX-512 引入了专门的 `vpconflictd` 冲突检测指令以及有序逐通道提交机制）来保证确定性写序。
3. **缓存行碎片化开销**：无论是 CPU 的 AVX-512 还是 GPU 的 SIMT 内存合并单元（Memory Coalescer），当一个 8 宽或 32 宽向量执行随机索引 Gather/Scatter 时，原本只需 **1–2 次缓存行事务** 的连续向量访存，会膨胀为最多 **$W$ 次独立缓存行事务**，直接把有效内存带宽打折到原来的 $1/8$ 甚至 $1/16$。

<div class="callout" markdown="1">
**现代 AI/HPC 框架如何解决“纯流模型的阿喀琉斯之踵”？**

Slide 50 尖锐指出纯流模型容易陷入“再多一个算子”的表达力困境，而 Slide 53 强调命令式数据并行语言（ISPC/CUDA）为了实用性牺牲了严格无副作用约束。现代深度学习编译器（如 **PyTorch 2.x Inductor + OpenAI Triton**、**TVM**、**Halide**）给出的工程折衷是**“高层受限计算图 + 底层显式分块命令式 Kernel”**：高层以受限张量算子图暴露全局数据流以便自动算子融合，底层允许工程师用块级命令式语言精准控制片上共享内存与向量加载，从而同时获得融合收益与灵活表达力。
</div>

---

## 6. 深度推导与工程自测练习

{% details 自测练习 1：ISPC 交错 vs. 分块访存的指令数、缓存行触及数与边界掩码推导 %}
**题目**：
在支持 AVX2（`programCount = 8`，`float` 占 4 字节，L1 Cache Line 大小 64 字节，数组 `x` 和 `result` 均按 64 字节对齐）的单核 CPU 上运行 `sinx`，数组长度为 $N = 1024$，泰勒展开项数 `terms = 5`。

1. 对比 **交错分配（Slide 6）** 与 **分块分配（Slide 11）** 在读取 `x[idx]` 时：（a）分别执行多少次外层向量迭代？（b）每次迭代中，8 个通道加载 `x[idx]` 分别触及多少个不同的 64B 缓存行？
2. 指出 Slide 11 分块代码中 `denom *= (j+3) * (j+4);` 的数学错误，并给出正确递推式。
3. 若将数组长度改为 $N = 1027$，使用 `foreach (i = 0 ... N)` 时，ISPC 编译器会如何处理最后 3 个元素？对性能有何影响？

**详细解答**：

1. **交错分配 vs. 分块分配定量分析**：
   - 外层向量迭代次数：两者相同，均为 $N / W = 1024 / 8 = 128$ 次向量迭代。
   - **交错分配**（`idx = i + programIndex`）：
     - 每轮 8 个通道读取 `x[i .. i+7]`，共 $8 \times 4 = 32$ 字节连续内存。
     - 由于首地址 64B 对齐且 $i$ 为 8 的倍数（字节偏移 $4i$ 为 32 的倍数），每次连续向量加载 `vmovaps` 严格落在 **1 个 64B 缓存行** 内！每两个连续迭代恰好消费完 1 个完整的 64B 缓存行，空间局部性利用率 $100\%$。
   - **分块分配**（`count = 128`，`idx = programIndex * 128 + i`）：
     - 第 `i` 轮中，8 个通道的地址步长为 $128 \times 4 = 512$ 字节（即相隔 8 个缓存行）。
     - 因此单条 `vgatherdps` 在每一轮都会触及 **8 个互不相同的 64B 缓存行**！虽然后续迭代会复用这些已装入 L1 的缓存行（L1 容量通常 32–48 KB，8 个流共 $8 \times 512\text{ B} = 4\text{ KB}$ 可驻留 L1），但每轮依然要承受 `vgatherdps` 拆分为 8 路标量地址计算与多周期 L1 端口竞争的巨大延迟惩罚，吞吐远低于单条 `vmovaps`。

2. **泰勒级数阶乘递推修正**：
   - $\sin(x) = x - \frac{x^3}{3!} + \frac{x^5}{5!} - \frac{x^7}{7!} + \dots$。
   - 当 `j = 1` 时，本轮使用了 `denom = 3! = 6`，为 `j = 2` 准备下一项分母 $5!$ 需乘以 $4 \times 5$；一般地，从 $(2j+1)!$ 递推到 $(2j+3)!$ 应乘以 $(2j+2)(2j+3)$。
   - Slide 11 误写为 `(j+3)*(j+4)`（在 `j = 2` 时给出 $5 \times 6$ 而非 $6 \times 7$），正确写法同 Slide 6：`denom *= (2*j+2) * (2*j+3);`。

3. **非整数倍长度 $N = 1027$ 的尾掩码处理**：
   - $1027 = 128 \times 8 + 3$。
   - 前 128 轮执行全活跃（All-on Mask）快速路径，无任何掩码开销；
   - 最后 1 轮启动尾循环，生成掩码 `mask = [1, 1, 1, 0, 0, 0, 0, 0]`，通过 `vmaskmovps` 只读写索引 `1024, 1025, 1026`，屏蔽其余 5 个通道以防越界。
   - 性能影响：仅多出 1 轮有效利用率为 $3/8 = 37.5\%$ 的尾迭代，总向量迭代数从 128 增至 129，额外开销不足 $0.8\%$；但若 $N$ 很小（如 $N = 11$），尾迭代占比就会显著拉低整体 SIMD 利用率。
{% enddetails %}

{% details 自测练习 2：NUMA 远程隐式加载 vs. MPI 显式 RDMA 传输的延迟与带宽建模 %}
**题目**：
某并行物理仿真需要在两个计算单元之间同步一块 $B = 64\text{ KB}$ 的边界数据（Halo Buffer）：
- **场景 A（双路 NUMA 节点内，共享地址空间）**：Core 5 运行的线程直接通过普通 C 指针逐元素读取位于 Socket 0 内存中的远程边界数组。已知缓存行大小为 $64\text{ B}$，忽略预取并发重叠时，单次远程缓存行缺失延迟为 $L_{\text{remote}} = 160\text{ ns}$；若开启硬件流预取使跨 Socket UPI 链路跑满有效带宽 $\beta_{\text{UPI}} = 20\text{ GB/s}$，则传输受带宽限制。
- **场景 B（集群节点间，MPI 显式 RDMA）**：采用 200 Gb/s Slingshot RDMA（有效单向带宽 $\beta_{\text{RDMA}} = 22\text{ GB/s}$，端到端启动延迟 $\alpha = 2.0\,\mu\text{s}$）一次性调用 `MPI_Isend` / `MPI_Irecv` 传输整块 $64\text{ KB}$ 缓冲区。

请计算并比较：
1. 场景 A 在**无预取串行缺失（如不规则链表/随机指针追逐）**下的总耗时，与**连续流预取跑满带宽**下的总耗时；
2. 场景 B 使用 Hockney 模型传输 $64\text{ KB}$ 的总耗时；
3. 如果边界数据只有 $B = 256\text{ B}$（4 个缓存行），两种场景的优劣如何反转？由此得出什么架构启示？

**详细解答**：

1. **场景 A（NUMA 隐式远程加载）**：
   - 总缓存行数：$N_{\text{CL}} = \frac{64 \times 1024\text{ B}}{64\text{ B}} = 1024$ 行。
   - **情况 A1（不规则指针追逐 / 无并发预取）**：每次加载串行等待上一个远程缺失返回：
     $$T_{A1} = 1024 \times 160\text{ ns} = 163.84\,\mu\text{s}$$
   - **情况 A2（连续数组 + 硬件流预取打满带宽）**：
     $$T_{A2} \approx \frac{65536\text{ B}}{20 \times 10^9\text{ B/s}} \approx 3.28\,\mu\text{s}$$

2. **场景 B（MPI 显式 RDMA 整块传输）**：
   - 代入 Hockney 模型 $T(B) = \alpha + B/\beta_{\text{RDMA}}$：
     $$T_B = 2.0\,\mu\text{s} + \frac{65536\text{ B}}{22 \times 10^9\text{ B/s}} \approx 2.0\,\mu\text{s} + 2.98\,\mu\text{s} = 4.98\,\mu\text{s}$$
   - **关键洞见**：当访问模式不规则时（A1），跨节点显式 RDMA 批量打包传输（$4.98\,\mu\text{s}$）反而比**节点内**隐式 NUMA 串行远程访存（$163.84\,\mu\text{s}$）快 **$32\times$ 以上**！共享地址空间隐式通信的“便利性”在细粒度随机远程访问下会变成性能灾难；而显式消息传递强制程序员先在本地打包（Pack）为连续缓冲区再批量发送，天然消除了逐行往返延迟。

3. **小载荷 $B = 256\text{ B}$（4 个缓存行）时的反转**：
   - 场景 A（即便无并发，仅 4 次串行远程缺失）：$T_{A1} = 4 \times 160\text{ ns} = 0.64\,\mu\text{s}$（有 MLP 并发时接近 $0.2\,\mu\text{s}$）。
   - 场景 B（RDMA）：$T_B = 2.0\,\mu\text{s} + \frac{256}{22 \times 10^9} \approx 2.01\,\mu\text{s}$，完全被 $2.0\,\mu\text{s}$ 的软件/网卡启动延迟 $\alpha$ 主导。
   - **架构启示**：共享地址空间在**细粒度、低延迟小数据交互**上拥有硬件缓存一致性直达优势；而消息传递/RDMA 在**粗粒度、大块连续数据批量同步**上能高效摊薄启动延迟并避免隐式缓存行乒乓——这正是现代超算采用“节点内共享内存 + 节点间 MPI”混合范式的定量根源。
{% enddetails %}

{% details 自测练习 3：操作系统线程调度与硬件上下文映射（Slide 63 深度拓展） %}
**题目**：
考虑 Slide 63 中的双核处理器：**2 个物理核心**，每核包含 **2 套 SMT 执行上下文**（芯片共 4 个逻辑核）、每核每周期最多发射 **2 条指令（1 条标量 + 1 条 8 宽 SIMD）**，每核私有 L1/L2 Cache。回答以下三个工程场景：

1. **场景 1（2 个计算密集型 pthread，如满负荷 `sinx`）**：若 OS 误将 2 个线程都调度到 Core 0 的两套 SMT 上下文上（Core 1 空闲），相比分散到 Core 0 与 Core 1，吞吐量损失多少？为什么？
2. **场景 2（4 个访存密集型 pthread，如随机图遍历）**：每个线程有 $60\%$ 的时间停顿在 DRAM 访存缺失上，仅 $40\%$ 的周期需要占用核心执行流水线。此时将 4 个线程全部填满 4 个 SMT 上下文，相比只跑 2 个线程（每核 1 个），每核有效流水线利用率大致如何变化？
3. **场景 3（5 个计算密集型 pthread 引发超订）**：若 OS 时间片为 $4\text{ ms}$，每次上下文切换含直接保存/恢复与冷缓存重建等效损耗为 $50\,\mu\text{s}$，除了时间片切换损耗，在同步屏障（Barrier）前还会引发什么严重的尾部延迟放大现象？

**详细解答**：

1. **2 个计算密集型线程挤在同核 vs. 分散到双核**：
   - 每个物理核心只有 **1 套标量 Exec 1 + 1 套 SIMD Exec 2**。对于几乎不停顿的计算密集型 `sinx`，单条线程已经打满该核心的执行单元带宽。
   - 若 OS 把 2 个线程放在同一物理核的两个 SMT 上下文上，它们只能交替争抢同一套执行单元并平分 L1/L2 容量，全芯片总吞吐仅有 **1 个物理核** 的能力（Core 1 完全闲置）；
   - 分散到 Core 0 Context 0 与 Core 1 Context 0 后，全芯片总吞吐达到 **2 个物理核**，吞吐直接翻倍（$2\times$）。因此，现代 OS 调度器（如 Linux CFS）必须感知 CPU 拓扑（Physical Core vs. SMT Sibling），优先做跨物理核负载均衡，再填充 SMT 兄弟线程。

2. **4 个访存密集型线程利用 SMT 隐藏延迟**：
   - 单核只跑 1 个访存密集型线程时，核心有 $60\%$ 的时间空转等待 DRAM，流水线利用率仅 $40\%$。
   - 在同一核心放入第 2 个独立访存线程（共 4 个线程填满 4 套 SMT 上下文）时，假设两线程停顿近似独立，两者**同时**停顿等待 DRAM 的概率降至 $0.6 \times 0.6 = 36\%$；因此至少有一个线程可发射执行指令的比例提升至 $1 - 0.36 = 64\%$（实际受 L1/L2 缓存容量竞争略低于理想值，通常可带来 $1.3\times\text{–}1.5\times$ 的实测加速）。
   - 这正是 Lecture 03 与 Slide 60 强调的硬件多线程本质：**SMT 不增加单核峰值算力，只用多线程切换掩盖长延迟停顿**。

3. **5 个计算密集型线程超订的屏障长尾放大（Load Imbalance Amplification）**：
   - 直接切换开销虽看似不大（$50\,\mu\text{s} / 4\text{ ms} \approx 1.25\%$），但对于需要全局屏障同步（`pthread_barrier_wait`）的并行迭代计算，超订会导致灾难性的**进度偏斜**：
   - 假设 5 个线程各自承担相同工作量 $W$（单线程独占一核需耗时 $T$）。在 2 个物理核（峰值总算力相当于 2 核）上并行运行时，前 4 个线程被调度器分配到 4 个 SMT 上下文并推进，而第 5 个线程被抢占挂起在就绪队列中；当先运行完的 4 个线程到达屏障时，它们全部空转等待那个被挂起的第 5 个线程继续拿时间片跑完剩余工作。
   - 更糟的是，如果屏障采用**用户态自旋等待（Busy-Wait Spin Barrier）**，到达屏障的线程会继续霸占物理核死循环空转，直到整个 $4\text{ ms}$ 时间片耗尽才把核心让给落后的第 5 个线程！这种“**抢占锁/屏障护航效应（Lock/Barrier Convoy）**”可使迭代延迟暴涨数倍甚至数十倍。因此，高性能并行运行时（如 OpenMP、ISPC `task` 线程池）通常将工作线程数严格绑定为物理核心数（或受控的 SMT 线程数），坚决避免计算线程超订。
{% enddetails %}
