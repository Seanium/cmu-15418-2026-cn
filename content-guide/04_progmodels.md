在 [Lecture 03](../03_basicarch/) 中，我们自底向上拆解了现代多核处理器的三大硬件并行引擎——多核复制、SIMD 向量单元与硬件多线程（SMT）。本讲（Lecture 04）的使命则是跨越软硬件边界，建立贯穿整门 CMU 15-418 课程的第一性原理方法论：**严格解耦编程抽象（Programming Abstraction）与底层软硬件实现（HW/SW Implementation）**。混淆“程序员脑中的执行模型”与“芯片和网络上的物理实现”，是并行编程中绝大多数正确性缺陷与性能盲区的根源。

<div class="callout" markdown="1">

**本讲在全课程体系中的定位（Learning Map）**

- **上承 [Lecture 03](../03_basicarch/)**：将物理核心、SIMD 向量通道与 SMT 执行上下文，正式提升为软件可见的并行编程原语（ISPC Gang / `task`、Pthreads/OpenMP、MPI 与数据并行/流模型）。
- **下启 [Lecture 05](../05_cuda_programming/) 与 [Lecture 06](../06_progbasics/)**：为后续 GPU/CUDA 混合编程模型（跨 SM 数据并行 + 块内共享内存）、并行分解四步法以及 [Lecture 08](../08_progperf2/) 的通信与局部性量化分析奠定抽象框架。
- **核心设计权衡——抽象距离（Abstraction Distance）**：抽象层级越高，代码越简洁、可移植性越强，但隐藏的硬件代价越多；抽象层级越低，性能越透明可预测，但开发与跨平台迁移成本越高。优秀并行系统的艺术，在于把抽象距离控制在“既足够低以保证性能可预测，又足够高以保留表达灵活性”的甜蜜点。

</div>

---

## 一、核心脉络与第一性原理：抽象、实现与系统栈

### 1.1 为什么必须区分“编程抽象”与“软硬件实现”

并行程序并非直接驱动晶体管，而是沿着一条逐层降级（Lowering）的接口链条落地：**编程抽象 → 语言或库接口 → 编译器 / 并行运行时 → 操作系统与系统调用 API → 硬件指令集架构（ISA，即软硬件契约边界）→ 微架构与互连网络**。

同一套编程抽象可以对应截然不同的底层实现，而同一台硬件也可以承载多种编程模型：

```text
+===========================================================================================+
| [编程抽象层]     ISPC (SPMD + task)   共享地址空间 (Pthreads/OMP)   消息传递 (MPI)   流/数据并行 |
| 程序员心智模型    并发逻辑实例组 Gang    全局公告板(隐式 load/store)  私有空间+显式消息  无副作用 map |
+===========================================================================================+
         |                             |                           |                  |
         v                             v                           v                  v
+-------------------------------------------------------------------------------------------+
| [语言/库与编译运行时层]                                                                     |
| · ISPC 编译器(LLVM):                · pthread/libgomp 线程池     · OpenMPI/MPICH    · 流编译器:  |
|   foreach -> 向量化+掩码化            · 首次触碰页分配              · 小消息 Eager     算子融合+  |
|   launch  -> 多核任务队列             · 锁/屏障同步原语             · 大消息 RDMA      数据预取   |
+-------------------------------------------------------------------------------------------+
         |                             |                           |                  |
         v                             v                           v                  v
+-------------------------------------------------------------------------------------------+
| [OS 与硬件接口层 (Syscall API / ISA)]                                                      |
| · Gang 无需 OS 线程介入              · OS 内核线程调度与页表       · libfabric/Verbs  · GPU 驱动/ |
| · x86-64 AVX2/AVX-512 向量指令       · x86-64/ARM 原子与访存指令   · 内核旁路注册 MR    PTX/SASS  |
+-------------------------------------------------------------------------------------------+
         |                             |                           |                  |
         v                             v                           v                  v
+===========================================================================================+
| [物理微架构与互连层]                                                                       |
| 1. 单核内部: 2 套取指译码 + 标量 Exec 1 + 8/16 宽 SIMD Exec 2 + 2-way SMT 上下文 + L1/L2    |
| 2. 片上/节点: Ring/Mesh/Crossbar 共享 L3 + 跨路一致性互连 (UPI / Infinity Fabric xGMI3)    |
| 3. 集群尺度: PCIe -> 高速网卡 DMA 引擎 (Slingshot / InfiniBand) -> Dragonfly / Fat-Tree    |
+===========================================================================================+
```

对比课件中的两张硬件回顾图，可以一眼定位不同抽象消耗的物理资源边界：

![Slide 59 硬件底座：四核 8 宽 SIMD 处理器——每个核心配备 1 套取指译码前端与 8 宽向量 ALU 通道，单核每周期通过共享指令流并行推进 8 个独立迭代，全芯片提供 32 路数据并行能力](/assets/images/04_progmodels_s59.png)

![Slide 62 完整四核芯片微架构：4 核 ×（2 套取指译码 + 标量 Exec 1 + 8 宽 SIMD Exec 2 + 2 套 SMT 执行上下文 + 私有 L1/L2），经片上互连共享 L3 与 DRAM 控制器——单芯片瞬时活跃硬件线程上限为 8 条](/assets/images/04_progmodels_s62.png)

从这两张硬件蓝图可以直接读出关键映射关系：
- **ISPC 的 Gang 抽象**仅消耗**单个物理核心**内部的 `SIMD Exec 2` 向量通道，完全不经过 OS 线程调度器；
- **Pthreads / OpenMP / ISPC `task`** 的并发控制流，则由操作系统或运行时线程池进一步映射到**多个物理核心与 SMT 执行上下文**上。

### 1.2 三大通信抽象与四大工程范式全景对比

编程模型的核心差异不仅在于如何表达并发计算，更在于**如何约束与表达通信（Communication）与合作（Cooperation）**。从最松散到最严格，三大经典通信模型构成一条清晰的结构约束光谱：

| 对比维度 | ISPC（SPMD-on-SIMD + `task`） | 共享地址空间（Pthreads / OpenMP） | 消息传递（MPI） | 数据并行 / 严格流模型（Stream / CUDA 家族） |
| :--- | :--- | :--- | :--- | :--- |
| **核心计算抽象** | **Gang**（锁步逻辑实例组）+ **`task`**（多核并发任务） | 独立线程（Thread），共享统一虚拟地址空间 | 独立进程（Rank），各自拥有完全隔离的私有地址空间 | `map(kernel, collection)`，对集合元素独立施加算子 |
| **结构约束强度** | 中等（鼓励无冲突迭代，但不禁止越界写） | **极低**（任意线程可随时读写任意共享地址） | **高（通信侧）**：数据交换全部显式化为消息 | **极高（计算侧）**：严格流要求无副作用、无跨迭代通信 |
| **通信语义** | Gang 内用跨通道原语（`reduce_add` / `shuffle`）；跨 Gang 走共享内存 | **隐式通信**：普通 `load`/`store` 暗中触发硬件缓存一致性协议搬运缓存行 | **显式通信**：点对点 `send`/`recv`（带 Tag）与集合通信 `AllReduce`，源码一目了然 | 严格流仅靠显式流连接、Gather/Scatter 与归约；CUDA 放宽为块内 Shared Memory |
| **同步机制** | Gang 内指令级隐式锁步（函数返回或 `foreach` 末尾汇聚）；跨 `task` 用 `sync` | 显式共享同步原语：Mutex、Spinlock、信号量、Barrier、原子指令 | 消息本身天然耦合同步语义（阻塞 `recv` / Rendezvous 握手）+ `MPI_Barrier` | `map`/Kernel 边界隐式全局屏障（CUDA 块内补充 `__syncthreads()`） |
| **典型物理底座** | 单核宽 SIMD（SSE4/AVX2/AVX-512/NEON）+ 节点内多核 CPU | 单节点 SMP/NUMA 多核服务器、共享 HBM3 的多 APU 节点（如 MI300A） | 分布式内存集群、超算（InfiniBand / Slingshot Dragonfly） | 经典向量机（Cray / CM-2）、GPU SIMT 阵列、AI 加速器与编译融合管线 |
| **核心性能陷阱** | 分块索引退化为 `vgatherdps`；`varying` 分支发散；忘记用 `task` 只跑单核 | 伪共享引发缓存行乒乓；远程 NUMA 访存延迟翻倍且源码不可见；锁竞争串行化 | 细粒度高频小消息被启动延迟 $\alpha$ 吞噬；阻塞收发序死锁；负载不均长尾 | 隐式索引写竞争（如 `shift_negative`）；“再多一个算子”表达困境；不规则 Gather/Scatter |

---

## 二、深度剖析 I：ISPC 案例——SPMD 抽象如何静态降级为 SIMD 硬件

**ISPC**（Intel SPMD Program Compiler）是理解“抽象与实现分离”的教科书级范本：
- **在编程抽象层**，它呈现的是 **SPMD**（Single Program, Multiple Data）心智模型——C++ 主程序调用一个 `export` ISPC 函数时，逻辑上会派生出一个包含 `programCount` 个**程序实例**（Program Instances）的 **Gang**，每个实例拥有唯一编号 `programIndex`（$0 \le \text{programIndex} < \text{programCount}$），并行执行同一份代码并在函数返回时全部汇聚完成；
- **在底层实现层**，ISPC 编译器（基于 LLVM）并未创建任何操作系统线程，而是把整个 Gang **静态编译为单核上的 SIMD 向量指令**（如 AVX2 8 宽或 AVX-512 16 宽），每个向量通道（Lane）承载一个逻辑程序实例。

### 2.1 `uniform` 与 `varying`：穿透抽象的优化提示与归约语义

ISPC 允许一点底层实现细节“透出”抽象层，其核心机制就是 `uniform` 与 `varying` 类型修饰符：
- **`uniform` 变量**（如数组基址 `x`、长度 `N`、内层循环计数器 `j`、系数 `denom` 与 `sign`）：声明所有程序实例在任意时刻对该变量持有完全相同的值。编译器将其映射为标量类型（`i32` / `float`），分配到标量寄存器并交由标量单元（对照 Slide 62 的 `Exec 1`）执行。**注意**：`uniform` 纯粹是性能优化提示，不影响算法语义正确性（除非用于导出函数返回值或与 `varying` 混用触发类型检查）。
- **`varying` 变量**（ISPC 默认类型，如 `programIndex`、`idx`、`value`、`numer`）：每个实例持有独立值，在 AVX2（$W = \text{programCount} = 8$）下直接扩宽为 `<8 x float>` / `<8 x i32>` 向量，驻留在 256-bit `ymm` 寄存器中并由 `SIMD Exec 2` 运算。

这一类型边界直接解释了课件 Slide 17–18 中的并行求和归约（Sum Reduction）案例：

```c
// 错误版本 sumall1：编译期类型错误！
export uniform float sumall1(uniform int N, uniform float* x) {
    uniform float sum = 0.0f;
    foreach (i = 0 ... N) {
        sum += x[i];  // 错误：无法将 8 路 varying float 直接累加到 1 个标量 uniform float
    }
    return sum;
}

// 正确版本 sumall2：私有局部累加 + 跨通道水平归约
export uniform float sumall2(uniform int N, uniform float* x) {
    float partial = 0.0f;           // varying float：每个实例独立累加（零跨通道通信）
    foreach (i = 0 ... N) {
        partial += x[i];            // 编译为连续向量加载 + vaddps ymm_partial, ymm_partial, [x+i*4]
    }
    return reduce_add(partial);     // 跨实例通信原语，返回所有实例一致的 uniform float
}
```

**底层等价性验证（Slide 18 自测核心）**：为什么 `sumall2` 与手写 C + AVX2 Intrinsics 完全等价？
1. 在 `foreach` 循环内，每个向量通道 $k \in \{0,\dots,7\}$ 只累加索引满足 $i \equiv k \pmod 8$ 的元素，8 个通道完全无数据依赖，每轮仅执行 1 条 `vmovups` + 1 条 `vaddps`；
2. 循环结束时，`reduce_add(partial)` 并不需要像教学伪代码那样落栈到 `tmp[8]`，实际由编译器生成 $\log_2 W = 3$ 步寄存器内树形水平归约（`vextractf128` → `vaddps` → `vhaddps` / 洗牌累加），在 `xmm0[0]` 产出标量总和。

### 2.2 交错分配、分块分配与 `foreach` 的访存量化对比

以泰勒展开计算 $\sin(x) = x - \frac{x^3}{3!} + \frac{x^5}{5!} - \frac{x^7}{7!} + \cdots$ 为例，对比两种手工工作分配策略在 AVX2（$W = 8$，`float` 占 4 字节，L1 Cache Line 为 64 字节）下的微架构表现：

| 分配策略 | 核心索引逻辑 | 同一周期 8 通道访存地址 | 生成的 AVX2 指令 | 单次加载触及缓存行数 | 性能特征 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **交错分配**（Interleaved，Slide 6/13） | `for (uniform int i=0; i<N; i+=programCount)`<br>`idx = i + programIndex;` | $x + 4(i + k)$，$k=0,\dots,7$<br>**32 字节严格连续** | `vmovups` / `vmovaps`（单条打包向量加载） | 1 行（64B 对齐时）或最多 2 行 | **最优**：L1 命中延迟 4–5 周期，吞吐高达 2 条/周期，空间局部性 $100\%$ |
| **分块分配**（Blocked，Slide 11/14） | `count = N / programCount;`<br>`start = programIndex * count;`<br>`idx = start + i;` | $x + 4(k \cdot \text{count} + i)$<br>**跨步 $4 \cdot \text{count}$ 字节** | `vgatherdps`（硬件 Gather，AVX2 才支持）或 SSE4 退化为 8 次标量加载拼接 | 当 $\text{count} \ge 16$（步长 $\ge 64\text{ B}$）时触及 **8 个独立缓存行** | **极差**：拆分为多条微操作争抢 L1D 端口，地址翻译与标签查找压力放大 $4\times$–$8\times$ |

**用 `foreach` 提升抽象层级（Slide 15）**：手写 `i += programCount` 既把分配策略硬编码进源码，又必须手动处理 $N \bmod W \neq 0$ 的边界。ISPC 的核心语言构造 `foreach (i = 0 ... N)` 将“声明独立迭代”与“分配策略”解耦：
1. **主循环快速路径**：按步长 $W$ 静态交错分配，执行 $N_{\text{aligned}} = \lfloor N / W \rfloor \times W$ 个元素，全程全掩码连续 `vmovups`；
2. **尾部掩码路径**：对剩余 $r = N \bmod W$ 个元素自动生成尾掩码 $m_k = \mathbb{I}(N_{\text{aligned}} + k < N)$，发射 `vmaskmovps`（AVX2）或零掩码指令 `vmovups zmm0 {k1}{z}, [mem]`（AVX-512），既杜绝越界段错误，又避免污染相邻内存。

<div class="callout" markdown="1">

**课件源码纠错提示（Slide 11 vs. Slide 6）**

仔细对照 Slide 6 与 Slide 11 的泰勒级数阶乘递推：第 `j` 轮使用分母 $(2j+1)!$，为第 `j+1` 轮准备 $(2j+3)!$ 必须乘以 $(2j+2)(2j+3)$。Slide 6 的写法 `denom *= (2*j+2) * (2*j+3);` 是正确的；而 Slide 11 分块示例误写为 `denom *= (j+3) * (j+4);`（在 `j = 2` 时算出 $5 \times 6$ 而非 $6 \times 7$），在作业实现中切勿照抄该笔误。

</div>

### 2.3 `varying` 条件分支的掩码降级与发散损耗模型

当 `foreach` 循环体内部出现依赖 `varying` 数据的分支（如 Slide 45 的 `if (x[i] < 0) y[i] = -x[i]; else y[i] = x[i];`）时，SIMD 硬件只有一套取指译码单元，无法让不同通道分别跳转。ISPC 编译器维护一个隐式的**当前活跃执行掩码 `__mask`**，采取两级代码生成策略：

1. **短纯算术分支（无副作用内存写）→ 无分支混合（Branchless Blending）**：用 `vcmpltps` 生成条件掩码，直接计算两条路径结果，再用 `vblendvps` 按掩码逐通道二选一写回，彻底消除分支预测失误。
2. **复杂分支体（含循环、函数调用或条件访存）→ 一致性短路检查（Coherence Check）**：
   ```asm
   vcmpltps  ymm2, ymm0, ymm1    ; cond_mask = (x[i] < 0)
   vpand     ymm3, ymm2, ymm_m   ; then_mask = __mask & cond_mask
   vmovmskps eax, ymm3           ; 提取 8 通道符号位为 8-bit 标量掩码
   test      eax, eax
   jz        .L_skip_then        ; 若全部通道都不进 then，直接跳过整块代码！
   ; ... 在活跃掩码 = then_mask 下执行 then 分支 ...
   .L_skip_then:
   vpandn    ymm4, ymm2, ymm_m   ; else_mask = __mask & (~cond_mask)
   vmovmskps eax, ymm4
   test      eax, eax
   jz        .L_skip_else        ; 若全部通道都进了 then，直接跳过 else！
   ```

由此得到 **SIMD 控制流发散（Control Divergence）效率公式**：设 `then` 与 `else` 分支耗时分别为 $T_{\text{then}}$ 与 $T_{\text{else}}$，宽度为 $W$ 的 Gang 中有 $k \in \{1, \dots, W-1\}$ 条通道走 `then`，则两条路径必须串行执行，实际通道利用率跌至：

$$\eta_{\text{SIMD}} = \frac{k \cdot T_{\text{then}} + (W - k) \cdot T_{\text{else}}}{W \cdot (T_{\text{then}} + T_{\text{else}})}$$

当 $T_{\text{then}} \approx T_{\text{else}}$ 时，只要发生发散，$\eta_{\text{SIMD}}$ 立刻腰斩至 $50\%$；若单边长分支（$T_{\text{then}} \gg T_{\text{else}} \approx 0$）仅有 $k = 1$ 条通道命中，利用率直接坍缩至 $1/W$（AVX2 上仅 $12.5\%$）。

### 2.4 单核天花板：Gang 之外的 ISPC `task`

Slide 19 刻意点出一个初学者极易踩中的误区：**上述全部 ISPC `foreach` 代码只能跑满 1 个物理核心！** 因为 Gang 抽象仅映射到单核 SIMD 单元。在 CMU GHC 实验室的 4 核或 8 核机器上，要同时吃满“跨核线程并行（TLP）+ 核内向量并行（DLP）”，必须启用 ISPC 的第二套抽象 **`task`**：
- 用 `task void sinx_task(...)` 声明可跨核并发执行的粗粒度任务；
- 在导出函数中通过 `launch[numTasks] sinx_task(...)` 将任务提交至轻量级多核线程池（底层对接 Pthreads / TBB / OpenMP 工作线程），最后调用 `sync;` 等待所有多核任务完成。

---

## 三、深度剖析 II：共享地址空间 vs. 消息传递——从微架构事务到集群尺度

### 3.1 共享地址空间：UMA 扩展墙、NUMA 权衡与隐式通信陷阱

在**共享地址空间模型**（Shared Address Space）中，所有线程共用同一张“大公告板”：线程 1 执行 `x = 1`，线程 2 轮询 `while (x == 0) {}` 即可观测到更新；互斥锁（Lock）、信号量等同步原语同样只是位于共享内存中的变量。它是串行编程最自然的延伸，但把巨大的复杂度压给了底层硬件架构：

1. **对称多处理器（SMP / UMA）的“舞厅”拓扑与扩展墙（Slide 29–31）**：
   - 所有处理器位于一侧，内存位于另一侧，中间通过互连网络相连，任何处理器访问未缓存内存的物理延迟完全一致（Uniform Memory Access）。
   - 三类经典互连的扩展瓶颈：
     - **共享总线（Shared Bus）**：广播监听简单，但物理带宽固定，核心数超过 8–16 核即迅速饱和；
     - **交叉开关（Crossbar）**：提供无阻塞全互连（如 Slide 31 的 Sun Niagara 2 / UltraSPARC T2 八核处理器），但硬件交叉点复杂度按 $O(P^2)$ 膨胀——Niagara 2 仅 8 核的 Crossbar 就吞噬了**接近一整颗处理器核心的硅片面积**；
     - **多级网络（Multi-stage Network）**：开关代价降至 $O(P \log P)$，但跳数增加导致所有访存延迟同步拉长。
   - **UMA 的致命悖论**：为了在系统规模扩大时强行维持“访问时间一致”，只能把所有内存都放在离每个核同样遥远的地方——**代价确实一致了，却变成了一致地糟糕（Uniformly Bad）**。

2. **非统一内存访问（NUMA）与隐蔽的远程访存事务（Slide 32–36）**：
   - NUMA 将物理内存就近挂载到各个处理器 Socket / 节点上。任意核心依然可以加载/存储全局任意地址，但访问**本地内存**拥有极低延迟与极高带宽，而访问**远程内存**必须穿越芯片间一致性互连（如 Intel QPI/UPI、AMD HyperTransport / Infinity Fabric xGMI3）。
   - **共享地址空间最大的工程陷阱**：源码中 `int v = a[i];` 与 `int u = b[i];` 在语法上毫无二致，但在物理硬件上却可能触发天壤之别的事务路径：

```text
[本地命中 / 本地 DRAM]   Core 5 Load -> L1 命中 (~1 ns) 或本 Socket DRAM (~70 ns)

[远程 NUMA 隐式通信]     Core 5 执行普通指令: mov eax, [addr_X]  (源码中完全看不出跨路通信！)
                            |
                            v
                         L1/L2/Socket-1 L3 全部未命中 -> 经 UPI / xGMI3 路由至 Socket-0 Home Agent
                            |
                            v
                         Socket-0 一致性目录检查: 若 Core 1 脏写则先触发介入回写 (Dirty Intervention),
                         否则读取 Socket-0 DRAM -> 沿互连返回整条 64B Cache Line (~140–200 ns)
```

   - 这意味着**缓存一致性硬件在系统尺度越大时成本越昂贵**（详细协议机制将在 [Lecture 10](../10_cachecoherence/) 与 [Lecture 11](../11_directorycoherence/) 展开）。即便是 SGI Altix UV 1000（4,096 核 Fat-Tree 共享地址空间）这类昂贵超算，程序员仍必须费尽心机做 NUMA 局部性调优（如 First-Touch 页绑定与线程亲和性），才能避免程序“正确但极慢”。

### 3.2 消息传递：显式边界、Hockney 模型与集群可扩展性

**消息传递模型**（Message Passing）走向另一极：每个执行实体（Rank）拥有**完全私有的地址空间**，严禁直接读写他人变量。唯一的数据交换途径是显式调用：
- `send(buf, dst, tag)`：将本地缓冲区发送给目标进程 `dst`，附带消息标签 `tag`；
- `recv(buf, src, tag)`：接收来自 `src`、匹配 `tag` 的数据并写入本地缓冲区。

这一严格约束换来了两项极强的系统红利：
1. **硬件去耦合与低成本线性扩展**：硬件无需实现全局缓存一致的跨节点 Load/Store，只需把商用服务器通过高速网络（InfiniBand、HPE Slingshot）连成集群即可运行 **MPI**。正如 Slide 40 所示，无论是定制的 IBM Blue Gene/P（从 4 核芯片逐级堆叠至 72 机柜、1 PF/s、288 TB 内存），还是通用 InfiniBand 工作站集群，都能以远低于全局硬件一致性的成本扩展到数万节点。
2. **通信透明与大块零拷贝传输**：源码中哪里有通信、搬运多少字节、何时同步一目了然。借助现代高速网卡的 **RDMA（远程直接内存访问）** 与内核旁路（Kernel Bypass），大消息采用 Rendezvous 握手后由网卡 DMA 引擎直接从源节点 DRAM 读出并写入目标节点 DRAM，全程零 CPU 拷贝、无 64B 缓存行失效风暴。

其单次点对点传输时间服从经典的 **Hockney 延迟-带宽模型**：

$$T_{\text{MPI}}(B) = \alpha + \frac{B}{\beta}$$

其中 $\alpha$ 为端到端软件栈与网络启动延迟（现代 InfiniBand/Slingshot RDMA 约 $1\text{–}3\,\mu\text{s}$），$B$ 为消息载荷字节数，$\beta$ 为链路有效带宽（如单端口 200 Gb/s Slingshot 理论 $25\text{ GB/s}$）。令延迟项与传输项相等可得**半带宽特征消息尺寸**：

$$B_{1/2} = \alpha \cdot \beta$$

当 $B \gg B_{1/2}$ 时（例如 $\alpha = 2\,\mu\text{s}, \beta = 22\text{ GB/s} \implies B_{1/2} = 44\text{ KB}$），启动延迟被充分摊薄，实测带宽逼近物理极限，且可通过非阻塞 `MPI_Isend` / `MPI_Irecv` 将通信与计算异步重叠。

![Slide 36 深度解析：LLNL El Capitan 超算的两级通信边界——单个节点内 4 颗 MI300A APU 通过全互连 xGMI3（2 × 64 GB/s/方向）构成统一缓存一致 NUMA 地址空间，跨 11,424 节点则经双口 Cassini 200G Slingshot 网卡（25 GB/s/方向/口）接入高可扩展 Dragonfly 拓扑网络](/assets/images/04_progmodels_s36.png)

![Slide 40 深度解析：消息传递硬件的成本与扩展优势——IBM Blue Gene/P（芯片 → 计算卡 → 节点卡 → 机柜 → 72 机柜 1 PF/s 系统）与商用 InfiniBand 集群无需跨系统全局缓存一致性硬件，即可平滑扩展至超大规模](/assets/images/04_progmodels_s40.png)

### 3.3 打破一对一迷思：抽象与机器的跨层模拟代价

Slide 41 给出了全讲最具洞察力的警示之一：**编程模型与物理机器的对应关系是模糊的（Fuzzy）**，但跨层模拟的两个方向在工程效率上极不对称：

| 跨层组合 | 底层实现机制 | 真实性能表现 | 工程定位 |
| :--- | :--- | :--- | :--- |
| **消息传递抽象跑在共享内存机器上**（MPI Intra-Node） | MPI 库自动检测同节点通信，绕过网卡，改用共享内存环形队列或 Linux `process_vm_readv` / CMA / XPMEM 单拷贝直传 | **极高效**：享受节点内内存带宽，同时保留 MPI 显式数据隔离、无隐式数据竞争的架构整洁性 | **工业界常态**（现代超算节点内常跑多 Rank MPI） |
| **共享地址空间抽象跑在分布式集群上**（Software DSM） | OS 将远程共享变量所在的虚拟内存页标记为无效（Invalid）；线程触发缺页异常（Page Fault），由异常处理器向远端发网络请求拉回整页 | **极低效**：单次缺页中断 + 网络 RTT 达数十微秒；且一致性粒度从 **64 B 缓存行**暴涨为 **4 KB 虚拟内存页**，引发灾难性**页级伪共享（Page-Level False Sharing）** | **极其罕见**（仅用于特定研究或极粗粒度只读共享） |

### 3.4 现代超算与 GPU 的混合编程现实

回顾 Slide 55–57，从 2008 年的 **LANL Roadrunner**（3,240 个异构节点，AMD Opteron 与 4 颗 IBM Cell 各自拥有分离的 16 GB / 4 GB 地址空间）演进到 2025 年的 **LLNL El Capitan**（11,424 个 HPE Cray EX255a 节点，每节点集成 4 颗 AMD Instinct MI300A APU，合计 96 个 Zen 4 CPU 核 + 912 个 CDNA 3 GPU 计算单元 + 512 GB 统一 HBM3，单颗 APU 带宽达 $5.3\text{ TB/s}$），现代大型机器在**不同物理尺度采用不同的硬件通信机制**，由此催生了两大主流**混合编程范式**：

1. **节点内共享地址空间 + 节点间消息传递**（OpenMP/Pthreads/HIP 统一内存 + MPI）：在硬件能高效维持一致性的单节点内（如 El Capitan 四颗 MI300A 之间通过全互连 Cache-Coherent Infinity Fabric 共享 512 GB HBM3）享受共享内存的便利；一旦跨越节点边界（进入 Slingshot-11 Dragonfly 网络），强制切换为显式 MPI 消息传递。
2. **跨核心数据并行 + 同核共享地址空间**（CUDA / OpenCL）：下一讲 [Lecture 05](../05_cuda_programming/) 将看到，GPU 正是用高度受限的数据并行（Grid 级独立 Thread Blocks）扩展到上百个 SM（如 Slide 34 的 NVIDIA B200 拥有 144 个 SM / 18,944 个 CUDA Cores），同时在落入同一 SM 的线程块内部开放片上 Shared Memory 与 `__syncthreads()`，允许有限度的细粒度协作。

---

## 四、深度剖析 III：数据并行、严格流模型与 Gather / Scatter 硬件代价

### 4.1 隐式索引的陷阱：从 `absolute_value` 到非确定性 `shift_negative`

数据并行模型的核心思想是**施加严格的计算结构**——将同一个函数 `map` 到大集合的每个元素上，各迭代彼此独立，并在 `map` 结束时隐式全局同步。然而，现代高性能语言（ISPC、CUDA、OpenCL）为了沿用 C 风格命令式语法的灵活性，并没有把“集合”做成一等语言对象，而是任由程序员通过数组下标隐式定义映射关系。对比课件 Slide 45–47 的三个 ISPC 程序，可以清晰看见自由度失控的边界：

```c
// 1. absolute_value (Slide 45): 规整的 1-to-1 元素映射，确定且安全
foreach (i = 0 ... N) {
    y[i] = (x[i] < 0) ? -x[i] : x[i];
}

// 2. absolute_repeat (Slide 46): 1-to-2 扩展写，合法但已偏离简单 map 直觉
foreach (i = 0 ... N) {
    float v = (x[i] < 0) ? -x[i] : x[i];
    y[2*i] = v;  y[2*i + 1] = v;
}

// 3. shift_negative (Slide 47): 非确定性写竞争 (Data Race)！
foreach (i = 0 ... N) {
    if (i >= 1 && x[i] < 0)
        y[i - 1] = x[i];   // 若 x[k] >= 0 且 x[k+1] < 0，迭代 k 与 k+1 同时写 y[k]！
    else
        y[i] = x[i];
}
```

**为何 `shift_negative` 是灾难性的？** 数据并行抽象（`foreach`）刻意**不承诺迭代的执行顺序**，也不提供细粒度互斥锁（因为那违背了数据并行的设计初衷）。当 `x[k] >= 0` 且 `x[k+1] < 0` 时，迭代 `k` 与迭代 `k+1` 会并发写入同一地址 `y[k]`，最终结果完全取决于硬件向量宽度与调度顺序，且静态编译器也因此丧失了安全重排与融合的依据。

### 4.2 严格流模型：算子融合的定量红利与“再多一个算子”困境

为了根治上述非确定性并释放编译器优化潜力，**严格流编程模型**（Stream Programming，Slide 48–50）将集合提升为一等公民 `stream<float>`，要求核函数（Kernel）严格**无副作用（Side-Effect Free）**，每次调用仅可见自己的输入、输出与私有临时变量。

这一硬约束赋予编译器全局数据流视角，带来两项决定性收益：
1. **确定性预取（Prefetching）**：输入输出地址在 Kernel 启动前即完全已知，硬件与编译器可提前将流数据拉入片上缓存，彻底隐藏访存延迟。
2. **生产者-消费者局部性与自动算子融合（Kernel Fusion）**：考察 Slide 49 的两级流管线 `foo(input, tmp); bar(tmp, output);`（数组长度 $N$，元素为 4 字节 `float`，两核合计每元素执行 $F$ 次浮点运算）：

- **未融合执行（两个独立 Kernel）**：`foo` 读 `input`（$4N$ B）写 `tmp`（$4N$ B）；`bar` 读 `tmp`（$4N$ B）写 `output`（$4N$ B）。片外 DRAM 总流量为：
  $$M_{\text{unfused}} = 4N + 4N + 4N + 4N = 16N\text{ Bytes}$$
- **流编译器融合执行（`output[i] = bar(foo(input[i]))`）**：中间结果 `tmp[i]` 全程驻留在片上寄存器中直接交付 `bar`，**完全消除中间流的片外落盘与重读**！片外 DRAM 总流量减半：
  $$M_{\text{fused}} = 4N + 4N = 8N\text{ Bytes}$$
- **算术强度（Arithmetic Intensity）翻倍**：
  $$\text{AI}_{\text{fused}} = \frac{F \cdot N}{8N} = 2 \cdot \frac{F \cdot N}{16N} = 2 \cdot \text{AI}_{\text{unfused}}$$

在访存受限（Memory-Bound）的科学计算与深度学习逐元素算子链（如 `LayerNorm + GeLU + Dropout`）中，算术强度翻倍意味着端到端吞吐直接接近 $2\times$ 提升！

**严格流模型的阿喀琉斯之踵（Slide 50）**：为了表达 `absolute_repeat` 这类非 1-to-1 索引模式，纯流系统必须不断扩充内置原语库（如 `stream_repeat(2, input, tmp)`），并祈祷编译器足够聪明能将其与下游 `absolute_value` 融合成单趟循环——否则就会多出一次整数组拷贝。系统设计师将其戏称为“**如果再多一个算子就好了**”困境（"If I just had one more operator..."）。现代 AI 编译器（如 **Halide、TVM、OpenAI Triton、PyTorch `torch.compile` Inductor**）给出的工业界解法，正是**双层混合架构**：高层用受限张量计算图捕捉全局依赖以实现自动算子融合，底层允许工程师用块级命令式语言精准操控片上缓冲与向量加载。

### 4.3 Gather 与 Scatter：不规则访存的硬件不对称性

数据并行模型中最关键的两个非连续通信原语是 **Gather**（聚拢读取：`tmp[i] = input[indices[i]]`）与 **Scatter**（散射写入：`output[indices[i]] = val[i]`）。Slide 52 展示了 8 宽向量指令 `gather(R1, R0, mem_base)`，其中索引向量 `R0 = [3, 12, 4, 9, 9, 15, 13, 0]` 暗藏着一个精妙的微架构细节——**索引 `9` 出现了两次（Lane 3 与 Lane 4）**：

1. **为什么 AVX2（2013）率先支持硬件 Gather，却直到 AVX-512 才补齐硬件 Scatter？**
   - **Gather 是只读且无冲突的**：Lane 3 与 Lane 4 同时读取 `mem_base[9]`，硬件只需把同一数值复制回两个目标通道，无任何数据冒险；
   - **Scatter 存在写后写（WAW）冲突**：若用同一索引向量 `R0` 执行 Scatter，Lane 3 与 Lane 4 都要写入 `mem_base[9]`！按顺序循环语义，高通道（Lane 4）必须覆盖低通道（Lane 3）的写入值。硬件必须增加冲突检测与有序提交电路（AVX-512 为此专门设计了 `vpconflictd` 指令与硬件有序 `vscatterdps`）。
2. **缓存行碎片化代价**：无论 CPU AVX-512 还是 GPU 硬件内存合并单元（Memory Coalescer），当 $W$ 条通道执行随机索引 Gather/Scatter 时，原本只需 **1–2 次 64B/128B 缓存行事务**的连续向量访问，最坏会退化为 **$W$ 次独立缓存行事务**，导致有效带宽暴跌至连续访存的 $1/8$ 甚至 $1/16$。

---

## 五、操作系统视角：线程到硬件执行上下文的映射（Slide 63 思想实验）

理解完编程语言与硬件架构后，最后一块关键拼图是**操作系统（OS）调度器**。回到 Slide 63 的双核思考题：假设芯片拥有 **2 个物理核心**、每核 **2 套 SMT 执行上下文**（共 4 个逻辑核）、每核每周期最多双发射 1 条标量 + 1 条 8 宽 SIMD 指令、每核私有 L1/L2 Cache。

1. **谁负责把 `pthread_create()` 创建的线程映射到物理执行上下文？**
   - 是**操作系统内核调度器**（如 Linux CFS/EEVDF）。Pthreads 抽象只承诺“独立并发控制流”，并不暴露也不保证物理核心绑定（除非显式调用 `pthread_setaffinity_np` / `sched_setaffinity`）。
2. **场景 A：程序派生 2 个计算密集型 pthread，OS 应如何分配？**
   - **正确做法**：分别调度到 **Core 0 Context 0** 与 **Core 1 Context 0**，同时激活两颗物理核的 2 套标量/SIMD 流水线与 2 份独立 L1/L2 缓存，获得完整 **$2\times$ 吞吐**。
   - **反面灾难**：若 OS 缺乏拓扑感知，把 2 个线程塞进同一物理核（Core 0）的两个 SMT 上下文，它们只能争抢同一套执行单元并平分 L1/L2，而 Core 1 完全闲置，吞吐直接腰斩。
3. **场景 B：程序派生 4 个访存密集型 pthread（每线程 $p_{\text{stall}} = 60\%$ 的周期停顿在 DRAM 缺失上）**：
   - 单核仅跑 1 个线程时，流水线有效利用率仅 $1 - 0.6 = 40\%$；
   - 填满全部 4 套 SMT 上下文（每核 2 线程）后，若两线程访存停顿近似独立，两者同时停顿的概率降至 $0.6^2 = 36\%$，单核有效利用率提升至 $1 - 0.36 = 64\%$（实测受 L1/L2 容量竞争略低，通常获得 $1.3\times\text{–}1.5\times$ 延迟隐藏收益）。
4. **场景 C：程序派生 5 个计算密集型 pthread（超订 Oversubscription）**：
   - 硬件瞬时最多只能容纳 4 条活跃线程，第 5 条线程被迫滞留就绪队列，依赖 OS 时间片轮转（通常数毫秒）抢占切换。
   - 除了上下文保存恢复与冷缓存重建开销，真正的性能杀手是**屏障/锁护航效应（Barrier/Lock Convoy）**：若 5 个线程通过用户态自旋屏障（Spin Barrier）或自旋锁同步，先完成本轮工作的 4 个线程会在屏障处死循环霸占全部 4 个硬件上下文，导致落后的第 5 个线程拿不到 CPU 时间片推进，必须干等整整一个 OS 时间片（毫秒级）才能被换入执行！这也是为什么 OpenMP 与 ISPC `task` 运行时默认严格将工作线程数匹配物理核数，坚决避免计算线程超订。

---

## 六、常见工程误区清单（Pitfalls）

1. **把 ISPC `foreach` 当作多核并行**：`foreach` 只驱动单核 SIMD 向量通道，在 16 核 CPU 上不配合 `task`/`launch` 或外层多线程，最多浪费 $15/16$ 的核心算力。
2. **把多核习惯的“分块切分”照搬进 SIMD 循环**：在多线程里按连续大块（Blocked）切分可以消除伪共享、提升缓存空间局部性；但在 SIMD Gang 内部按大块切分反而让同一时钟的 $W$ 个通道跨步访存，被迫退化为昂贵的 `vgatherdps`。正确范式是**跨核分块（Blocked across Cores）+ 核内交错（Interleaved across SIMD Lanes）**！
3. **忽视 NUMA 拓扑，把所有共享内存当作等距数组**：在双路服务器或多 APU 节点上，由主线程单线程初始化全部数组（First-Touch 策略将所有物理页分配在 Socket 0），随后多核并行计算时 Socket 1 的核心全部承受远程跨路高延迟访存。正确做法是**并行初始化数组**，让每个工作线程首次触碰自己负责的数据分区。
4. **在共享地址空间模型里误用软件 DSM 直觉或忽略细粒度通信成本**：共享变量读写在源码中毫无视觉警示，容易写出频繁修改相邻变量的伪共享（False Sharing）代码，触发隐式缓存行乒乓（详见 [Lecture 08](../08_progperf2/) 与 [Lecture 10](../10_cachecoherence/)）。
5. **在命令式数据并行循环中写入带偏移的共享下标**：如 `shift_negative` 中的 `y[i-1] = x[i]`，既制造非确定性写竞争，又破坏编译器自动向量化与算子融合前提。需要跨元素写时，应改为“**拉取式 Gather**”（由目标元素 `i` 主动读取 `x[i]` 与 `x[i+1]` 决定 `y[i]` 的最终值），将写冲突转化为只读无冲突计算！

---

## 七、工程自测思考题（可展开解析）

<details class="problem-details">
<summary>自测题 1：ISPC 交错 vs. 分块访存的缓存行触及数、尾掩码与跨核混合划分</summary>
<div class="details-body" markdown="1">

**题目**：在一颗 4 核、支持 AVX2（`programCount = 8`，单精度 `float` 为 4 字节，L1 Cache Line 为 64 字节）的 CPU 上计算 `sinx`，数组 `x` 与 `result` 均按 64 字节对齐，长度 $N = 1027$。

1. 若只在单核上运行，对比交错分配与分块分配（假设先取 $N = 1024$ 以便整除）读取 `x[idx]` 时：外层向量迭代各多少次？每次向量加载分别触及几个不同的 64B 缓存行？
2. 当长度变为 $N = 1027$ 且使用 `foreach (i = 0 ... N)` 时，编译器如何处理尾部 3 个元素？对单核总向量迭代次数的影响比例是多少？
3. 若要同时吃满该 CPU 的全部 4 核与每核 8 宽 SIMD，如何组合分块分配与交错分配，才能同时实现“零跨核伪共享”与“零 SIMD Gather”？

**参考解析**：

1. **单核交错 vs. 分块量化对比（$N = 1024$）**：
   - 外层向量迭代次数相同，均为 $1024 / 8 = 128$ 次。
   - **交错分配**（`idx = i + programIndex`）：每轮读取 8 个连续 `float`（32 字节）。因为首地址 64B 对齐且 $4i$ 为 32 的倍数，单条 `vmovaps` 严格命中 **1 个 64B 缓存行**，连续两轮正好消费完一整行，空间局部性 $100\%$。
   - **分块分配**（`count = 128`，`idx = programIndex * 128 + i`）：每轮 8 个通道的字节跨步为 $128 \times 4 = 512\text{ B}$（相隔 8 个缓存行），单条 `vgatherdps` 每轮必须触及 **8 个互不相同的 64B 缓存行**，承受严重的多路地址计算与 L1D 端口竞争惩罚。
2. **尾掩码处理（$N = 1027$）**：
   - $1027 = 128 \times 8 + 3$。前 128 轮走全活跃快速路径（`vmovups`）；第 129 轮启用尾循环，生成掩码 `[1, 1, 1, 0, 0, 0, 0, 0]`，通过 `vmaskmovps` 只安全读写索引 `1024, 1025, 1026`，屏蔽其余 5 个通道防止越界。
   - 迭代数从 128 增至 129，尾开销仅占 $1/129 \approx 0.78\%$（但若 $N$ 很小，如 $N = 11$，尾迭代占比会高达 $50\%$）。
3. **两级混合划分最优解**：
   - **外层跨核按大块切分（Blocked across Cores）**：将 $N$ 按 64B 缓存行边界对齐切成 4 个连续大块（每块约 256 个 `float` = 16 个完整缓存行），通过 ISPC `launch[4]` 交给 4 个物理核，各核写回完全不共享任何缓存行，彻底杜绝伪共享；
   - **内层核内按 SIMD 交错（Interleaved across Lanes）**：每个 `task` 内部对自己的连续区间执行 `foreach (i = start ... end)`，确保每条 SIMD 加载都是连续单位步长 `vmovups`，零 Gather 开销。

</div>
</details>

<details class="problem-details">
<summary>自测题 2：NUMA 隐式远程加载 vs. MPI 显式 RDMA 的 Hockney 临界载荷推导</summary>
<div class="details-body" markdown="1">

**题目**：并行仿真需在两个计算单元间同步一块大小为 $B$ 字节的边界数据（Halo Buffer）：
- **场景 A（双路 NUMA 节点内，共享地址空间）**：Core 5 通过普通指针读取位于 Socket 0 内存的远程数据（Cache Line $64\text{ B}$）。若数据布局不规则（指针追逐，无并发预取），单次远程缓存行缺失串行延迟为 $L_{\text{remote}} = 160\text{ ns}$；若连续布局开启硬件流预取，跨路 UPI 有效带宽为 $\beta_{\text{UPI}} = 20\text{ GB/s}$（忽略首行启动延迟）。
- **场景 B（集群节点间，MPI 显式 RDMA）**：200 Gb/s Slingshot RDMA 有效单向带宽 $\beta_{\text{RDMA}} = 22\text{ GB/s}$，端到端启动延迟 $\alpha = 2.0\,\mu\text{s}$，采用整块 `MPI_Isend` / `MPI_Irecv` 传输。

1. 当 $B = 64\text{ KB}$ 时，分别计算场景 A（不规则追逐 $T_{A1}$、连续流预取 $T_{A2}$）与场景 B（$T_B$）的总耗时。
2. 求解场景 B（跨节点 RDMA）比场景 A1（节点内不规则远程串行缺失）更快的**临界载荷大小 $B^*$**。
3. 当 $B = 256\text{ B}$（4 个缓存行）时，谁更快？这一反转揭示了什么系统架构原则？

**参考解析**：

1. **$B = 64\text{ KB} = 65536\text{ B}$（$1024$ 个 64B 缓存行）的定量对比**：
   - 场景 A1（节点内不规则指针追逐）：
     $$T_{A1} = 1024 \times 160\text{ ns} = 163.84\,\mu\text{s}$$
   - 场景 A2（节点内连续流预取打满带宽）：
     $$T_{A2} \approx \frac{65536\text{ B}}{20 \times 10^9\text{ B/s}} = 3.28\,\mu\text{s}$$
   - 场景 B（跨节点 MPI 显式 RDMA，Hockney 模型）：
     $$T_B = \alpha + \frac{B}{\beta_{\text{RDMA}}} = 2.0\,\mu\text{s} + \frac{65536\text{ B}}{22 \times 10^9\text{ B/s}} \approx 2.0 + 2.98 = 4.98\,\mu\text{s}$$
   - **惊人结论**：当访问不规则时，**跨节点**显式批量 RDMA（$4.98\,\mu\text{s}$）竟比**节点内**隐式 NUMA 远程指针追逐（$163.84\,\mu\text{s}$）快 **$32.9\times$**！
2. **临界载荷 $B^*$ 求解**：
   - 节点内不规则追逐的等效带宽仅为 $\beta_{\text{chase}} = \frac{64\text{ B}}{160\text{ ns}} = 0.4\text{ GB/s}$。
   - 令 $T_B = T_{A1}$：
     $$2.0 \times 10^{-6} + \frac{B^*}{22 \times 10^9} = \frac{B^*}{0.4 \times 10^9}$$
     $$B^* \left(\frac{1}{0.4} - \frac{1}{22}\right) \times 10^{-9} = 2.0 \times 10^{-6} \implies B^* \approx \frac{2000}{2.4545} \approx 815\text{ Bytes}$$
   - 只要不规则传输超过约 **13 个缓存行（~832 B）**，显式打包批量发消息就会全面碾压隐式逐行远程缺失！
3. **小载荷 $B = 256\text{ B}$（4 行）时的反转**：
   - 场景 A1 仅需 $4 \times 160\text{ ns} = 0.64\,\mu\text{s}$（若有内存级并行 MLP 甚至逼近 $0.2\,\mu\text{s}$）；
   - 场景 B 耗时 $2.0 + 0.01 = 2.01\,\mu\text{s}$，完全被 $2.0\,\mu\text{s}$ 的启动延迟 $\alpha$ 拖垮。
   - **架构原则**：共享地址空间在**细粒度、低延迟小数据交互**上拥有硬件缓存直达优势；消息传递/RDMA 在**粗粒度大块批量通信**上能摊薄 $\alpha$ 并消除缓存行乒乓——这正是现代超算（如 El Capitan）采取“节点内一致性共享内存 + 节点间 MPI”混合架构的定量根源。

</div>
</details>

<details class="problem-details">
<summary>自测题 3：严格流算子融合加速比推导与 shift_negative 竞态的无锁重构</summary>
<div class="details-body" markdown="1">

**题目**：
1. 某深度学习推理流水线依次对长度为 $N$ 的 `float32` 向量执行 3 个逐元素算子：$t_1 = f_1(x)$、$t_2 = f_2(t_1)$、$y = f_3(t_2)$，三个算子合计每元素需要 12 次浮点运算（12 FLOPs）。运行在峰值算力 $10\text{ TFLOP/s}$、DRAM 有效带宽 $500\text{ GB/s}$ 的加速器上（硬件脊点 $\text{AI}_{\text{ridge}} = 10000 / 500 = 20\text{ FLOP/Byte}$）。分别计算**完全未融合**与**三算子完全融合**时的片外访存量、算术强度与理论最高性能（FLOP/s）及端到端加速比。
2. 指出 Slide 47 `shift_negative` 发生写竞争的精确条件，并将其重构为**100% 确定性、完全无写冲突**的 ISPC `foreach` 实现（假设语义定义为：若 `x[i+1] < 0` 则左移覆盖 `y[i]`，否则保留 `x[i]` 若其非负）。

**参考解析**：

1. **三算子融合的定量屋顶线（Roofline）收益**：
   - **未融合**：每个算子读 $4N$ B、写 $4N$ B，3 个算子共产生片外流量：
     $$M_{\text{unfused}} = 3 \times (4N + 4N) = 24N\text{ Bytes}$$
     算术强度 $\text{AI}_{\text{unfused}} = \frac{12N}{24N} = 0.5\text{ FLOP/Byte} \ll 20$（重度访存受限）。
     理论性能上限：$P_{\text{unfused}} = 500\text{ GB/s} \times 0.5 = 250\text{ GFLOP/s}$。
   - **三算子完全融合**：中间张量 $t_1, t_2$ 全部停留在寄存器内，仅读一次 `x`（$4N$ B）并写一次 `y`（$4N$ B）：
     $$M_{\text{fused}} = 4N + 4N = 8N\text{ Bytes}$$
     算术强度 $\text{AI}_{\text{fused}} = \frac{12N}{8N} = 1.5\text{ FLOP/Byte} < 20$（仍为访存受限）。
     理论性能上限：$P_{\text{fused}} = 500\text{ GB/s} \times 1.5 = 750\text{ GFLOP/s}$。
   - **端到端加速比**：$\frac{750}{250} = \mathbf{3.0\times}$！更一般地，$K$ 个访存受限的逐元素算子完全融合后，在未触及算力天花板前可获得高达 **$K\times$** 的吞吐提升。
2. **`shift_negative` 竞态条件与拉取式（Gather-Style）重构**：
   - **精确竞态条件**：当存在任意索引 $k \in [0, N-2]$ 同时满足 `x[k] >= 0`（导致迭代 `k` 写 `y[k] = x[k]`）且 `x[k+1] < 0`（导致迭代 `k+1` 写 `y[k] = x[k+1]`）时，两个并发迭代争写同一内存单元 `y[k]`。
   - **无冲突重构（Scatter 转 Gather，每个迭代只写自己的 `y[i]`）**：
     ```c
     export void shift_negative_deterministic(
         uniform int N, uniform float* x, uniform float* y)
     {
         foreach (i = 0 ... N) {
             if (i + 1 < N && x[i + 1] < 0)
                 y[i] = x[i + 1];      // 由目标位置 i 主动拉取右侧负值，写地址严格唯一！
             else if (x[i] >= 0)
                 y[i] = x[i];
         }
     }
     ```
     核心思想是并行程序设计中的黄金转化——**将“生产者散射写（Push/Scatter）”反转为“消费者聚拢读（Pull/Gather）”**，把不安全的并发写冲突降级为完全确定性的只读共享！

</div>
</details>

<details class="problem-details">
<summary>自测题 4：OS 拓扑调度、SMT 停顿重叠与超订自旋屏障护航效应（Slide 63 拓展）</summary>
<div class="details-body" markdown="1">

**题目**：在 Slide 63 的双核处理器（2 个物理核心 × 每核 2 套 SMT 上下文 = 4 个逻辑核，OS 时间片 $Q = 4\text{ ms}$）上运行迭代同步程序（每轮计算末尾调用用户态自旋屏障 `spin_barrier()`）：

1. 运行 **2 个计算密集型 pthread** 时，如果错误地把两者绑定到同一物理核心的两个 SMT 逻辑核（如 Linux 上的 CPU 0 与 CPU 2），相比绑定到不同物理核心（CPU 0 与 CPU 1），吞吐损失约多少？
2. 运行 **4 个访存密集型 pthread**（单线程独占一核时，每轮 $70\%$ 时间停顿在 DRAM 访存上），忽略缓存容量竞争时，相比只跑 2 个线程（每核 1 线程），全芯片流水线利用率的理论提升倍率是多少？
3. 运行 **5 个计算密集型 pthread**（每线程单轮纯计算耗时 $T_{\text{work}} = 0.5\text{ ms}$），假设采用用户态自旋屏障，解释为什么单轮迭代时间可能从理想的 $\frac{5 \times 0.5}{2} = 1.25\text{ ms}$ 暴涨至超过 **$4.5\text{ ms}$**？

**参考解析**：

1. **同核双 SMT 兄弟线程争抢执行单元**：
   - 每颗物理核心只有 1 套标量 `Exec 1` 与 1 套 8 宽 `SIMD Exec 2`。计算密集型线程几乎不停顿，单线程已将本核执行端口打满。
   - 把 2 个线程挤在同一物理核，另一颗物理核完全空转，总算力仅为 1 核能力，相比跨物理核部署损失约 **$50\%$** 吞吐（甚至因 L1/L2 缓存容量减半而更差）。
2. **SMT 延迟隐藏的理论倍率**：
   - 每核跑 1 个线程：核心忙碌比例 $U_1 = 1 - 0.7 = 30\%$；
   - 每核跑 2 个独立访存线程：两线程同时等待 DRAM 的概率为 $0.7 \times 0.7 = 49\%$，因此至少有一个线程可发射指令的比例为 $U_2 = 1 - 0.49 = 51\%$；
   - 理论吞吐提升倍率：$U_2 / U_1 = 51\% / 30\% = \mathbf{1.70\times}$（工程上因两线程共享 L1/L2 引发容量缺失，实测通常落在 $1.35\times\text{–}1.55\times$）。
3. **5 线程超订触发的自旋屏障护航效应（Spin-Barrier Convoy）**：
   - 芯片最多同时运行 4 个线程（T1–T4），第 5 个线程（T5）被挂起在 OS 就绪队列中等待时间片；
   - T1–T4 跑完各自的 $0.5\text{ ms}$ 计算工作后到达 `spin_barrier()`，因为用户态自旋屏障持续执行空循环检查计数器，OS 调度器误以为这 4 个线程仍在“积极工作”，**不会主动将其切出**；
   - 于是 4 个已完成工作的线程死占全部 4 个硬件上下文疯狂自旋，直到完整耗尽 **$Q = 4\text{ ms}$** 的 OS 时间片后，调度器才强制抢占其中一个线程，把落后的 T5 换上核心跑完它的 $0.5\text{ ms}$！
   - 最终单轮迭代耗时暴涨至 $4.0 + 0.5 = \mathbf{4.5\text{ ms}}$（较理想值 $1.25\text{ ms}$ 恶化 **$3.6\times$**）。工程解法：要么将计算线程数严格等于物理核数消除超订，要么在超订环境下使用带内核休眠的 `futex` / `pthread_barrier_wait` 替代纯自旋等待。

</div>
</details>
