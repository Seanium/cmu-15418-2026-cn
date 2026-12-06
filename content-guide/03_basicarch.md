如果说 Lecture 02 揭示了**单指令流指令级并行（ILP）的收益递减墙与功耗墙**，那么 Lecture 03 则正式给出了现代处理器（CPU 与 GPU）跨越这堵墙的**四大微架构支柱**：用**多核复制（Multi-Core）**替代无止境的单核复杂度堆砌，用 **SIMD 向量化**将取指/译码控制开销均摊到多条运算通道，用**硬件多线程（Hardware Multi-Threading）**以吞吐换延迟来掩盖百周期级 DRAM 停顿，并直面现代芯片最残酷的物理天花板——**内存带宽与算术强度（Arithmetic Intensity）**。本精学版在保留全部核心图解的基础上，对每一条架构权衡给出完整的数学推导、硬件面积/端口分析与可执行性能建模。

---

## 一、体系结构全景与学习路线图

现代并行计算机的所有硬件特性，本质上都是对两类核心瓶颈的工程回应：

```text
                       现代处理器微架构设计空间的四大支柱
                                       │
          ┌────────────────────────────┴────────────────────────────┐
          ▼                                                         ▼
   【维度 A：扩大并行算力】                                   【维度 B：攻克访存墙】
   ├── 1. 多核复制 (Multi-Core / TLP)                        ├── 3. 访存延迟 (Latency: ~100–300 cycles)
   │      独立指令流，以简单核心换取总吞吐                     │      ├─ 降低延迟：多级缓存 (L1/L2/L3)
   │      代价：串行代码变慢，需软件显式并行                   │      └─ 隐藏延迟：硬件预取 + 硬件多线程 (MT/SMT)
   └── 2. 向量执行 (SIMD / DLP)                              └── 4. 访存带宽 (Bandwidth: 25–3000+ GB/s)
          共享指令流，摊薄取指/译码硅片成本                          物理极限！任何延迟隐藏都无法突破带宽天花板
          代价：控制流分歧 (Divergence) 导致通道掩码浪费             解法：提升算术强度 (AI) 与片上数据复用
```

<div class="callout" markdown="1">
**架构师的第一直觉**：在阅读任何并行程序性能剖析（Profiling）报告前，先问四个正交问题：
1. **核数利用率（TLP）**：所有物理核心是否都在执行独立线程？
2. **向量通道效率（SIMD）**：指令流是否已向量化，且分支分歧是否让大部分通道被掩码丢弃？
3. **停顿掩盖度（Latency Hiding）**：硬件线程数与片上上下文容量是否足以在 DRAM 访存期间保持 ALU 忙碌？
4. **带宽天花板（Bandwidth Bound）**：程序的算术强度 $\text{AI}$ 是否超过硬件脊点（Ridge Point）？若低于脊点，再优化线程调度或指令排布也无法突破显存/内存总线极限。
</div>

---

## 二、多核复制的硅片经济学：Pollack 定律与单核退化悖论

课件第 13–15 页抛出了一个反直觉的数值例子：将一颗复杂大核替换为两颗简单核心，单核速度降至原先的 $0.75\times$，双核聚合速度可达 $2 \times 0.75 = 1.5\times$；但如果运行未并行化的串行 `sinx`，程序反而退化为 $0.75\times$。

这一数字并非随意拍脑袋，而是源于微架构领域著名的**波拉克经验定律（Pollack's Rule）**：在相同制程节点下，单核微架构性能大致与核心晶体管面积的平方根成正比：

$$\text{Perf}_{\text{single}}(A) \propto \sqrt{A}$$

假设总芯片核心面积预算固定为 $A_0$，若将其均分为 $N$ 颗结构更简洁的对称核心（每核面积 $A_0 / N$），则：

- **单核性能**：$\text{Perf}_{\text{1-core}} = \sqrt{\frac{A_0}{N}} = \frac{1}{\sqrt{N}} \cdot \text{Perf}_{\text{baseline}}$
- **全芯片理想并行吞吐**：$\text{Perf}_{N\text{-core}} = N \cdot \frac{1}{\sqrt{N}} \cdot \text{Perf}_{\text{baseline}} = \sqrt{N} \cdot \text{Perf}_{\text{baseline}}$

代入 $N = 2$ 可得：单核性能为 $1/\sqrt{2} \approx 0.707\times$（与课件 $0.75\times$ 高度吻合），双核聚合吞吐为 $\sqrt{2} \approx 1.414\times$（与课件 $1.5\times$ 高度吻合）。同时，由于乱序发射队列（Issue Queue）、旁路网络（Bypass Network）和重命名表的动态功耗随核心发射宽度超线性增长，采用 $N$ 颗简化核心在**每瓦特性能（Perf/Watt）**上的优势甚至远大于面积效率优势。

![课件 Slide 39：Intel Core i9 (Coffee Lake) 8 核 × 8 宽 AVX2 SIMD 芯片组织与 CMU 校内机器规格。多核提供 8 条独立控制流，每核内部用一套 Fetch/Decode 驱动 8 条 32 位浮点 ALU 通道，形成“跨核 TLP + 核内 DLP”的两级并行。](/assets/images/03_basicarch_s39.png)

---

## 三、SIMD 向量化与控制流分歧的精确效率模型

### 3.1 硬件为何偏爱 SIMD：控制开销摊薄

在一颗现代 CPU 核心中，真正执行加乘运算的浮点 ALU 仅占极小的硅片面积；大头开销在于前端取指、x86 变长译码、寄存器重命名、乱序调度器以及分支预测器。SIMD 通过让**一套控制前端同时向 $W$ 条数据通道（Lanes）广播同一条指令**，在几乎不增加前端控制晶体管的前提下，使单核峰值算力扩大 $W$ 倍（SSE $W=4$、AVX2 $W=8$、AVX-512 $W=16$、NVIDIA GPU Warp $W=32$）。

对比 CPU 与 GPU 的两种实现路线：

| 对比维度 | CPU 显式 SIMD（Explicit SIMD） | GPU 隐式 SIMD / SIMT（Implicit SIMD） |
| :--- | :--- | :--- |
| **指令集呈现** | 二进制中显式包含向量指令（`vmovaps`, `vmulps`, `vfmadd231ps`） | 编译器生成看似标量的线程指令（PTX / SASS 标量视角） |
| **向量化时机** | **编译期**（手写 Intrinsics / `forall` 语言 / 自动向量化） | **运行期硬件**将 32 个相邻线程捆绑为一个 Warp 锁步发射 |
| **分支掩码实现** | 软件/编译器生成比较掩码指令（`vcmpps`）+ 条件混合（`vblendvps` / AVX-512 `k0–k7` 谓词寄存器） | 硬件维护 **Active Mask（活跃掩码）** 与 **SIMT 重聚栈（Reconvergence Stack）** 自动管理 |
| **典型宽度 $W$** | 4（SSE）、8（AVX2）、16（AVX-512） | 32（NVIDIA Warp）、32/64（AMD Wavefront） |

### 3.2 控制流分歧（Control Divergence）的数学推导

![课件 Slide 34：8 宽 SIMD 在 `if (x > 0)` 分支上的掩码执行时序图。条件求值掩码为 `T, T, F, T, F, F, F, F`，两个分支必须串行轮流执行，非活跃通道的计算结果被丢弃（红叉）。](/assets/images/03_basicarch_s34.png)

考虑一个宽度为 $W$ 的 SIMD 执行单元处理 `if (cond) { ThenBlock } else { ElseBlock }`：
- 设 `ThenBlock` 需要 $C_{\text{then}}$ 个周期，`ElseBlock` 需要 $C_{\text{else}}$ 个周期；
- 设当前向量组（或 Warp）中有 $k \in \{0, 1, \dots, W\}$ 条通道满足 `cond == true`，其余 $W - k$ 条通道满足 `cond == false`。

根据分支一致性分为两种情况：

1. **一致性执行（Coherent Execution，$k = W$ 或 $k = 0$）**：
   - 若 $k = W$，硬件/编译期分支跳过 `ElseBlock`，总耗时 $C_{\text{then}}$，全部 $W$ 条通道均有效，通道利用率 $\eta_{\text{SIMD}} = 100\%$；
   - 若 $k = 0$，跳过 `ThenBlock`，总耗时 $C_{\text{else}}$，利用率 $\eta_{\text{SIMD}} = 100\%$。
2. **分歧执行（Divergent Execution，$1 \le k \le W - 1$）**：
   - 硬件必须**串行执行两条路径**，总消耗时钟周期为 $C_{\text{then}} + C_{\text{else}}$，总供给通道周期（Lane-Cycles）为 $W(C_{\text{then}} + C_{\text{else}})$；
   - 其中真正产生有效结果的通道周期为 $k \cdot C_{\text{then}} + (W - k) \cdot C_{\text{else}}$；
   - 因此，该分支区块的 **SIMD 通道有效利用率**精确为：

$$\eta_{\text{SIMD}}(k) = \frac{k \cdot C_{\text{then}} + (W - k) \cdot C_{\text{else}}}{W \cdot (C_{\text{then}} + C_{\text{else}})}$$

**代入课件 Slide 34 精确验证**：图中 $W = 8$，$k = 3$（ALU 1、2、4 为 `T`），$C_{\text{then}} = 3$ 周期，$C_{\text{else}} = 2$ 周期：

$$\eta_{\text{SIMD}}(3) = \frac{3 \times 3 + 5 \times 2}{8 \times (3 + 2)} = \frac{9 + 10}{40} = \frac{19}{40} = 47.5\%$$

再考察**极端最坏情况**：当存在极长单边分支（$C_{\text{then}} \gg C_{\text{else}} \approx 0$）且仅有 $k = 1$ 条通道命中该分支时：

$$\lim_{C_{\text{else}} \to 0} \eta_{\text{SIMD}}(1) = \frac{1}{W}$$

在 8 宽 AVX2 上效率暴跌至 **$1/8 = 12.5\%$**；在 32 宽 GPU Warp 上暴跌至 **$1/32 = 3.125\%$**！

更严峻的是**高宽度下的概率坍缩**：假设各元素进入 `if` 分支彼此独立且概率为 $p$，整个宽度为 $W$ 的向量组保持一致（无需串行执行两条路径）的概率仅为：

$$P(\text{coherent}) = p^W + (1 - p)^W$$

若 $p = 0.5$：
- 在 $W = 8$ 的 CPU AVX2 上，$P(\text{coherent}) = 2 \times 0.5^8 \approx 0.78\%$；
- 在 $W = 32$ 的 GPU Warp 上，$P(\text{coherent}) = 2 \times 0.5^{32} \approx 4.66 \times 10^{-10}$（几乎 100% 发生分歧）！

<div class="callout" markdown="1">
**工程优化启示**：对抗 SIMD/SIMT 分歧的核心手段并非避免写 `if`，而是**确保分支条件在同一向量组/Warp 内高度一致**——例如在物理仿真、光线追踪或稀疏矩阵计算中，预先按任务类型或空间区域对输入数据进行**流压缩（Stream Compaction）**或**基数排序（Radix Sort）**，使走向相同分支的元素在内存中连续排布。
</div>

---

## 四、硬件多线程与延迟隐藏：利特尔定律（Little's Law）定量推导

### 4.1 为什么多线程能“藏住”百周期级访存停顿？

缓存（Caches）与硬件多线程（Multi-Threading）对抗访存停顿的物理机制截然不同：
- **缓存（Latency Reduction）**：把数据拉到离 ALU 只有 1–4 周期距离的片上 SRAM，**缩短**单次访存本身的等待时间；
- **硬件多线程（Latency Hiding）**：不缩短单次 DRAM 访问的物理延迟（依然是 100–300 周期），而是在线程 A 等待 DRAM 返回的空窗期内，将 ALU 切换给就绪的线程 B、C、D 执行，使 ALU 在时间轴上持续满载。

### 4.2 基于利特尔定律（Little's Law）的最小硬件线程数推导

排队论中的**利特尔定律**指出：在稳态系统中，系统内平均并发任务数 $L$ 等于平均吞吐率 $\lambda$ 与单任务平均驻留时间 $W$ 的乘积：

$$L = \lambda \cdot W$$

将一颗处理器核心的“执行-停顿”循环建模为稳态闭环系统：
- 设每个线程连续执行 $T_{\text{run}}$ 个周期的算术指令后，发起一次主存访问并触发长度为 $L_{\text{stall}}$ 个周期的访存停顿；
- 单个线程完成一轮“执行 + 停顿”的总周期数为 $W_{\text{cycle}} = T_{\text{run}} + L_{\text{stall}}$；
- 为使核心 ALU 达到 $100\%$ 饱和利用率，核心每 $T_{\text{run}}$ 周期必须完成 1 个线程的计算段，即目标服务吞吐率为 $\lambda_{\text{target}} = \frac{1}{T_{\text{run}}}$（单位：线程段 / 周期）。

代入利特尔定律，维持 ALU 满载所需的最小并发硬件线程数为：

$$N_{\text{hw-threads}} \ge \left\lceil \lambda_{\text{target}} \cdot W_{\text{cycle}} \right\rceil = \left\lceil \frac{T_{\text{run}} + L_{\text{stall}}}{T_{\text{run}}} \right\rceil = 1 + \left\lceil \frac{L_{\text{stall}}}{T_{\text{run}}} \right\rceil$$

当访存延迟远大于连续计算区间（$L_{\text{stall}} \gg T_{\text{run}}$）时，常近似写作工程速算公式：

$$N_{\text{hw-threads}} \ge \left\lceil \frac{L_{\text{stall}}}{T_{\text{run}}} \right\rceil$$

**直观物理解释**：当 Thread 1 进入长达 $L_{\text{stall}}$ 周期的停顿时，必须至少还有 $\lceil L_{\text{stall}} / T_{\text{run}} \rceil$ 个**其他**就绪线程轮番顶上（各执行 $T_{\text{run}}$ 周期），才能在 Thread 1 数据返回前不出现任何空泡；加上正在停顿的 Thread 1 本身，总计需要 $1 + \lceil L_{\text{stall}} / T_{\text{run}} \rceil$ 个硬件线程。

### 4.3 计入切换开销：粗粒度 vs 细粒度多线程

- **细粒度交错多线程（Fine-Grained Interleaved MT）**：硬件在每个周期零开销切换线程（$T_{\text{switch}} = 0$），每个线程指令流水线天然隔离（无须复杂转发/冒险检测），只要 $N \ge 1 + \lceil L_{\text{stall}} / T_{\text{run}} \rceil$ 即可达到 $100\%$ ALU 利用率。
- **粗粒度多线程（Coarse-Grained / Switch-on-Event MT）**：仅在遭遇长延迟停顿（如 L2/L3 Cache Miss）时切换线程，需要冲刷并重新填充流水线，产生 $T_{\text{switch}}$ 周期的切换气泡。此时：
  - 单核最高可达 ALU 利用率受限于切换气泡：
    $$U_{\max} = \frac{T_{\text{run}}}{T_{\text{run}} + T_{\text{switch}}}$$
  - 隐藏 $L_{\text{stall}}$ 所需线程数为 $N_{\text{hw-threads}} \ge 1 + \left\lceil \frac{L_{\text{stall}}}{T_{\text{run}} + T_{\text{switch}}} \right\rceil$。

### 4.4 吞吐计算权衡与带宽-延迟积（Bandwidth-Delay Product）

当芯片上实际驻留 $N > 1 + L_{\text{stall}} / T_{\text{run}}$ 个就绪线程时，系统进入**吞吐饱和区**：
- **整体吞吐量**达到峰值（每周期都有指令发射）；
- **单线程完成时间**被拉长：原本单线程独占核时一轮耗时 $T_{\text{run}} + L_{\text{stall}}$；现在需排队等待其他 $N - 1$ 个线程各跑一轮，单线程周期膨胀至 $N \cdot T_{\text{run}} > T_{\text{run}} + L_{\text{stall}}$（这正是 Slide 55 中 Thread 1 处于 `Runnable` 状态却必须等待的根源）。

将利特尔定律直接应用于**片外 DRAM 内存子系统**，还可得到决定内存并行度（MLP）的**带宽-延迟积（Bandwidth-Delay Product, BDP）**：

$$\text{Bytes-in-Flight} = B_{\text{mem}} \times L_{\text{DRAM}}$$

以 NVIDIA GTX 480 为例（$B_{\text{mem}} = 177\text{ GB/s}$，假设片外 GDDR5 有效访问延迟 $L_{\text{DRAM}} \approx 300\text{ ns}$）：

$$\text{Bytes-in-Flight} = 177 \times 10^9\text{ B/s} \times 300 \times 10^{-9}\text{ s} = 53.1\text{ KB}$$

这意味着为了真正打满 177 GB/s 的显存总线，整颗 GPU 上在任意时刻必须同时有超过 **53 KB**（即超过 400 个 128 字节缓存行！）的**未完成访存事务（Outstanding Memory Requests）**处于在途状态。这正是 GPU 需要全片维护 23,000+ 并发线程的物理根源。

---

## 五、四大微架构执行槽位全景对比（Superscalar / Fine-Grained MT / SMT / SIMD）

为了彻底消除概念混淆，下面用一张精确的执行槽位时序图（假设核内发射宽度为 4 槽，时间沿纵轴向下推进），横向对比四种硬件机制如何消除**横向浪费（Horizontal Waste，同一周期内有发射槽空闲）**与**纵向浪费（Vertical Waste，整个时钟周期因长停顿完全空转）**：

```text
  时钟   (A) 单线程超标量         (B) 细粒度交错多线程      (C) 同时多线程 (SMT)        (D) 4 宽 SIMD 向量核
  周期   (Superscalar ILP)       (Fine-Grained MT)        (Superscalar + MT)         (Single Stream, 4 Lanes)
        Slot0 Slot1 Slot2 Slot3  Slot0 Slot1 Slot2 Slot3  Slot0 Slot1 Slot2 Slot3    Lane0 Lane1 Lane2 Lane3
  ────  ───────────────────────  ───────────────────────  ───────────────────────    ───────────────────────
   T1   [ T1 ][ T1 ][    ][    ] [ T1 ][ T1 ][    ][    ] [ T1 ][ T1 ][ T2 ][ T2 ]   [I0:d0][I0:d1][I0:d2][I0:d3]
   T2   [ T1 ][    ][    ][    ] [ T2 ][    ][    ][    ] [ T1 ][ T2 ][ T3 ][ T3 ]   [I1:d0][I1:d1][I1:d2][I1:d3]
   T3   [    ][    ][    ][    ] [ T3 ][ T3 ][ T3 ][    ] [ T2 ][ T3 ][ T4 ][    ]   [I2:d0][  X  ][I2:d2][  X  ]
   T4   [    ][    ][    ][    ] [ T4 ][ T4 ][    ][    ] [ T3 ][ T4 ][ T4 ][ T1 ]   [  X  ][I3:d1][  X  ][I3:d3]
   T5   [ T1 ][ T1 ][ T1 ][    ] [ T1 ][ T1 ][ T1 ][    ] [ T1 ][ T1 ][ T2 ][ T3 ]   [I4:d0][I4:d1][I4:d2][I4:d3]
   T6   [    ][    ][    ][    ] [ T2 ][ T2 ][    ][    ] [ T2 ][ T4 ][ T4 ][ T1 ]   [  ..  全 4 通道 DRAM 停顿 .. ]
  ────  ───────────────────────  ───────────────────────  ───────────────────────    ───────────────────────
  浪费  严重横向浪费 + 严重纵向   消除纵向浪费(T1停顿时切    同时消除横向浪费与纵向      零前端冗余，但分支分歧(T3/T4)
  特征  浪费(T3/T4/T6全空泡)      T2/T3/T4)，但仍有横向浪费  浪费！单周期混发多条线程    产生掩码空洞(X)，且仍惧停顿
```

| 架构形态 | 消除横向浪费 | 消除纵向浪费 | 指令流数/周期 | 硬件核心复杂度来源 |
| :--- | :---: | :---: | :---: | :--- |
| **单线程超标量（Superscalar）** | 部分（受限于单线程 ILP） | 差（长访存停顿导致全核空转） | 1 | 乱序调度器、ROB、重命名表 |
| **粗粒度多线程（Coarse-Grained MT）** | 否 | 较好（但有 $T_{\text{switch}}$ 气泡） | 1 | 多套寄存器文件 + 停顿检测 |
| **细粒度交错多线程（Fine-Grained MT）** | 否 | 极佳（零周期切换） | 1 | 多套寄存器文件 + 逐周期多路选择器 |
| **同时多线程（SMT / Hyper-Threading）** | **极佳** | **极佳** | 多条（典型 2–4） | 宽超标量 + 多套重命名/前端 + 高端口寄存器堆 |
| **SIMD 向量执行** | 极佳（前提：控制流一致） | 否（需叠加硬件多线程！） | 1（广播到 $W$ 通道） | 宽向量数据通路 + 谓词掩码逻辑 |

现代旗舰处理器**并非多选一，而是四者正交叠加**：例如 Slide 80 中的四核 CPU 同时集成了**多核 + 超标量 + 8 宽 SIMD + 2 路 SMT**；而 NVIDIA GPU 则采用**极大规模多核（SM）+ 32 宽隐式 SIMD（Warp）+ 细粒度多 Warp 交错调度**。

---

## 六、片上寄存器文件容量权衡：SRAM 面积与多端口缩放物理极限

![课件 Slide 58：固定片上上下文存储划分为 4 套大型执行上下文（低延迟隐藏能力，高单线程工作集容量），与 16 套小型上下文形成直接的硅片容量博弈。](/assets/images/03_basicarch_s58.png)

为什么不能在每颗 CPU 核心上简单复制 64 套硬件线程上下文来获得无敌的延迟隐藏能力？这背后受制于两道坚硬的硅片物理约束：**固定 SRAM 容量分割**与**多端口 SRAM 面积二次方爆炸**。

### 6.1 固定容量约束与 GPU 占用率悬崖（Occupancy Cliff）

对于片上总容量为 $C_{\text{RF}}$ 字节的寄存器文件，若 SIMD 宽度为 $W_{\text{SIMD}}$、每条数据通道（线程）占用 $R_{\text{per-thread}}$ 个 32 位（4 字节）寄存器，则核内可同时驻留的硬件线程组（Warp）上限为：

$$N_{\text{warps}} = \min\!\left(N_{\text{warps, max}},\; \left\lfloor \frac{C_{\text{RF}}}{W_{\text{SIMD}} \cdot R_{\text{per-thread}} \cdot 4\text{ B}} \right\rfloor\right)$$

以课件第 62 页 **NVIDIA GTX 480（Fermi SM）**的真实参数为例：$C_{\text{RF}} = 128\text{ KB} = 32,768$ 个 32 位寄存器，$W_{\text{SIMD}} = 32$，$N_{\text{warps, max}} = 48$：
- 若想跑满 48 个 Warp（1,536 个并发线程，100% 占用率），每个线程最多只能使用 $\lfloor 32768 / 1536 \rfloor = \mathbf{21}$ **个 32 位寄存器**；
- 如果程序员在核函数里多定义了几个局部浮点变量，使编译器分配的寄存器增至 $R_{\text{per-thread}} = 32$ 个，则单核可驻留 Warp 数瞬间跌落至 $\lfloor 32768 / (32 \times 32) \rfloor = \mathbf{32}$ **个 Warp**（占用率降至 $66.7\%$）；
- 若增至 64 个寄存器/线程，Warp 数进一步腰斩至 **16 个 Warp**（仅 33.3% 占用率），延迟隐藏能力大幅削弱！

### 6.2 硬件底层揭秘：为什么 CPU SMT 止步于 2–4 线程，而 GPU 能塞下 128 KB？

这取决于 **SRAM 端口数（Ports）的硅片面积缩放定律**：
- 一个标准单端口（1R/W）6T SRAM 存储单元面积记为 $A_0$；
- 在宽发射超标量 + SMT CPU 中，为了在同一周期内让多条独立指令并行读取源操作数并写回结果，集中式物理寄存器文件（PRF）需要支持极高的读写端口数（例如 4 宽发射乘加架构需要 $P_R = 8\text{–}12$ 个读端口、$P_W = 4\text{–}6$ 个写端口，总端口数 $P = P_R + P_W$）；
- 每增加 1 个端口，既要在水平方向增加 1 条字线（Wordline）与访问晶体管，又要在垂直方向增加 1–2 条位线（Bitline），导致单个 SRAM 单元的硅片面积随端口数近似呈**二次方增长**：

$$A_{\text{cell}}(P) \propto (1 + \alpha P)^2 \quad \Longrightarrow \quad \text{高端口数下 } A_{\text{cell}}(P) = \Theta(P^2)$$

同时，位线寄生电容与存取延迟、动态功耗也随 $P$ 急剧攀升。因此：
- **CPU（超标量 + SMT）**：要求超低单线程延迟与多发射任意寄存器直读，必须采用高端口 SRAM，故单核寄存器文件容量受限（几 KB 级别），SMT 线程数通常止步于 **2 路（x86）或 4–8 路（IBM POWER）**。
- **GPU（SIMT 细粒度交错）**：放弃了全局多端口集中式寄存器堆，改用**多体交错的单端口 SRAM Bank（Multi-Banked 1R/1W SRAM）+ 操作数收集器（Operand Collector）**——因为同一周期只需为 1–2 个 Warp 顺序组装操作数，容忍略高访问延迟与 Bank 冲突，换取极高的 SRAM 面积密度，得以在每颗 SM 上轻松塞入 **128 KB（Fermi）乃至 256 KB（Ampere / Hopper / Blackwell）**的超大容量寄存器文件！

---

## 七、内存带宽墙与算术强度（Roofline 第一性原理）

![课件 Slide 65：CPU 与 GPU 存储层次结构对比。CPU 以“8 MB 大缓存 + 预取”压低访存次数，GPU 以“128 KB 巨型寄存器上下文 + 177 GB/s 高带宽”硬扛高并发访存。](/assets/images/03_basicarch_s65.png)

### 7.1 Roofline 性能上界与脊点（Ridge Point）推导

令芯片峰值计算吞吐为 $P_{\text{peak}}$（单位：FLOP/s），片外主存持续带宽为 $B_{\text{mem}}$（单位：Byte/s），程序的**算术强度（Arithmetic Intensity, AI）**定义为每从主存搬运 1 字节数据所执行的浮点运算次数：

$$\text{AI} = \frac{\text{Total FLOPs}}{\text{Total Bytes Transferred from/to DRAM}} \quad [\text{FLOP/Byte}]$$

处理器在稳态下实际能达到的性能上界受限于算力与带宽二者中的较小值：

$$P_{\text{attained}} \le \min\!\Big(P_{\text{peak}},\;\; \text{AI} \times B_{\text{mem}}\Big)$$

两条界限的交点称为硬件的**脊点（Ridge Point）**，即打满芯片算力所需的**最低临界算术强度**：

$$\text{AI}^* = \frac{P_{\text{peak}}}{B_{\text{mem}}}$$

- 当 $\text{AI} < \text{AI}^*$ 时，程序处于**带宽受限区（Bandwidth-Bound）**，实际效率仅为 $\eta = \text{AI} / \text{AI}^*$，此时**再增加硬件线程数或优化延迟隐藏也无法带来任何加速**；
- 当 $\text{AI} \ge \text{AI}^*$ 时，程序进入**计算受限区（Compute-Bound）**，此时 ALU 吞吐成为主导瓶颈。

### 7.2 精确复核课件 Slide 66：GTX 480 vs Core i7 向量乘法

对于超大单精度向量逐元素乘法 `C[i] = A[i] * B[i]`（假设无缓存复用）：
- 每次迭代：读 `A[i]`（4 B）+ 读 `B[i]`（4 B）+ 写 `C[i]`（4 B）$= 12\text{ B}$，执行 1 次浮点乘法（1 FLOP）；
- 算术强度：$\text{AI} = \frac{1\text{ FLOP}}{12\text{ B}} \approx \mathbf{0.0833\text{ FLOP/B}}$。

代入 **NVIDIA GTX 480** 参数（480 个 MUL 单元 @ 1.2 GHz，$B_{\text{mem}} = 177\text{ GB/s}$）：
1. 仅按单乘法算力：$P_{\text{peak, MUL}} = 480 \times 1.2\text{ GHz} = 576\text{ GFLOP/s}$；
2. 喂饱全部 480 个 ALU 所需带宽：
   $$B_{\text{req}} = \frac{P_{\text{peak, MUL}}}{\text{AI}} = 576 \times 10^9 \times 12\text{ B/s} = 6,912\text{ GB/s} \approx 6.91\text{ TB/s}\;\; (\text{按 } 1024^4 \text{ 换算为 } 6.29\text{ TiB/s，课件写作 } \sim 6.4\text{ TB/s})$$
3. 硬件脊点：$\text{AI}^* = \frac{576\text{ GFLOP/s}}{177\text{ GB/s}} = \mathbf{3.25\text{ FLOP/B}}$（若按 FMA 2 FLOPs/cycle 计则为 $6.51\text{ FLOP/B}$）；
4. 实际可达性能与算力利用率：
   $$P_{\text{attained, GPU}} = 0.0833 \times 177 \approx \mathbf{14.75\text{ GFLOP/s}}, \qquad \eta_{\text{GPU}} = \frac{14.75}{576} \approx \mathbf{2.56\%}\; (\approx 3\%)$$
5. 对比 **Core i7 Gen 4 四核 CPU**（2.6 GHz，8 宽 AVX2，$B_{\text{mem}} = 25\text{ GB/s}$）：
   $$P_{\text{attained, CPU}} = 0.0833 \times 25 \approx \mathbf{2.08\text{ GFLOP/s}}, \qquad \frac{P_{\text{attained, GPU}}}{P_{\text{attained, CPU}}} = \frac{177}{25} = \mathbf{7.08\times}\; (\approx 7\times)$$

这给出了一个极其深刻的工程推论：**在带宽受限负载上，GPU 相比 CPU 的加速比几乎精确等于两者的显存/内存带宽之比（$177/25 \approx 7\times$），而与两者几十倍的峰值 FLOPS 差距无关！**

---

## 八、操作系统线程调度与硬件上下文映射（深度解析 Slide 81）

在 Slide 80–81 搭建的完整现代芯片模型中，必须清晰划清**操作系统（OS）**与**处理器硬件调度器（Hardware Thread Scheduler）**的职责边界：

- **操作系统层（毫秒级调度）**：负责将软件创建的 `pthreads` 映射到处理器暴露给 OS 的逻辑核（Hardware Execution Contexts / Logical CPUs）；
- **处理器硬件层（时钟周期级调度）**：一旦多个线程已加载进同一物理核的多套硬件上下文（如 2 路 SMT），由核心内部硬件在每个时钟周期零延迟决定发射哪条线程的指令，完全不经过 OS。

对于 Slide 81 的 **2 物理核 × 每核 2 套硬件上下文（共 4 个逻辑核）**芯片：
1. **启动 2 个 `pthreads`**：现代 OS（如 Linux CFS 调度器）感知 CPU 拓扑（SMT sibling masks），会将 2 个线程分散放置到 **Core 0 Context 0** 与 **Core 1 Context 0**，使每个线程独享 100% 的核心执行流水线、8 宽 SIMD 单元与 L1/L2 缓存，而非挤在同一物理核的 2 个 SMT 槽中互相抢占资源。
2. **启动 5 个 `pthreads`（超订 Oversubscription）**：硬件仅有 4 套上下文，无法同时容纳 5 个线程。OS 必须不断挂起某一个线程（将全部标量与 AVX 向量寄存器写回内存栈），再加载第 5 个线程的状态。这不仅引入微秒级上下文切换开销，还会破坏 L1/L2 缓存的局部性，甚至引发同步屏障（Barrier）上的**锁持有者被抢占（Lock-Holder Preemption）**严重性能退化。

---

## 九、深度推导与自测实战题

{% details 自测题 1：利特尔定律延迟隐藏与粗/细粒度多线程利用率计算 %}
**题目**：某单核处理器每次连续执行 $T_{\text{run}} = 12$ 个时钟周期的算术指令后，必然触发一次耗时 $L_{\text{stall}} = 180$ 个时钟周期的 DRAM 访存停顿。假设所有线程之间彼此独立且内存带宽尚未饱和：
1. 若采用**细粒度交错多线程**（切换开销 $T_{\text{switch}} = 0$），最少需要多少个硬件线程才能达到 $100\%$ ALU 利用率？此时单个线程完成一轮“计算 + 访存”的耗时与独占核心时相比是否变长？
2. 若实际芯片仅支持 $N = 8$ 个硬件线程（细粒度），此时的稳态 ALU 利用率是多少？
3. 若改为**粗粒度多线程**，每次停顿切换需要 $T_{\text{switch}} = 3$ 个周期冲刷与重填流水线，那么在足够多硬件线程下，该核心最高能达到的 ALU 利用率上限是多少？隐藏全部 180 周期停顿至少需要多少个硬件线程？

**解析与推导**：
1. **细粒度零切换开销最小线程数**：
   代入利特尔定律精确公式：
   $$N_{\min} = 1 + \left\lceil \frac{L_{\text{stall}}}{T_{\text{run}}} \right\rceil = 1 + \left\lceil \frac{180}{12} \right\rceil = 1 + 15 = \mathbf{16\text{ 个硬件线程}}$$
   此时 $N_{\min} \cdot T_{\text{run}} = 16 \times 12 = 192$ 周期，正好等于单线程独占核心时的单轮周期 $T_{\text{run}} + L_{\text{stall}} = 12 + 180 = 192$ 周期——即在恰好饱和的临界点 $N = 16$ 上，单线程延迟**没有变长**。但若继续增加到 $N = 20$ 个线程，单线程单轮耗时将膨胀至 $20 \times 12 = 240$ 周期（延长 $25\%$），尽管总吞吐仍维持在 $100\%$。
2. **欠饱和状态（$N = 8$）的 ALU 利用率**：
   当 $N < N_{\min}$ 时，所有 8 个线程完成计算段共需 $8 \times 12 = 96$ 周期，之后核心仍需空等 $192 - 96 = 96$ 周期直到 Thread 1 数据返回。因此稳态利用率为：
   $$U(8) = \frac{N \cdot T_{\text{run}}}{T_{\text{run}} + L_{\text{stall}}} = \frac{8 \times 12}{12 + 180} = \frac{96}{192} = \mathbf{50\%}$$
3. **粗粒度多线程（$T_{\text{switch}} = 3$）**：
   每运行 12 个有效周期就必须付出 3 个周期的切换气泡，因此单核最高 ALU 利用率被锁死在：
   $$U_{\max} = \frac{T_{\text{run}}}{T_{\text{run}} + T_{\text{switch}}} = \frac{12}{12 + 3} = \mathbf{80\%}$$
   每次轮换一个其他线程可填补 $T_{\text{run}} + T_{\text{switch}} = 15$ 个周期的停顿窗口，故完全覆盖 $L_{\text{stall}} = 180$ 周期所需最少硬件线程数为：
   $$N_{\text{coarse, min}} = 1 + \left\lceil \frac{180}{12 + 3} \right\rceil = 1 + 12 = \mathbf{13\text{ 个硬件线程}}$$
{% enddetails %}

{% details 自测题 2：SIMD 控制流分歧效率与 GPU 寄存器文件占用率悬崖 %}
**题目**：
1. 某 32 宽 GPU Warp 执行一段 `if / else` 代码块：`if` 分支耗时 20 周期，`else` 分支耗时 4 周期。假设某个 Warp 中有 4 条线程进入 `if` 分支，其余 28 条线程进入 `else` 分支。计算该分支期间的 SIMD 通道有效利用率 $\eta_{\text{SIMD}}$，以及与理想无分歧情况（假设所有线程均只执行各自路径且无等待）相比的相对吞吐损失。
2. 某 GPU SM 拥有 **128 KB** 寄存器文件（32 位寄存器），Warp 宽度为 32，硬件调度器最多支持 **48 个并发 Warp**。某 CUDA 核函数初版每个线程占用 28 个 32 位寄存器；经过循环展开优化后，每个线程占用增加到 40 个 32 位寄存器。分别计算优化前后的最大并发 Warp 数与硬件占用率（Occupancy），并判断循环展开是否可能导致性能不升反降。

**解析与推导**：
1. **32 宽 Warp 分歧利用率计算**：
   已知 $W = 32$，$k = 4$，$W - k = 28$，$C_{\text{then}} = 20$，$C_{\text{else}} = 4$。
   - 有效通道周期：$4 \times 20 + 28 \times 4 = 80 + 112 = 192$；
   - 总供给通道周期：$32 \times (20 + 4) = 32 \times 24 = 768$；
   - 通道有效利用率：
     $$\eta_{\text{SIMD}} = \frac{192}{768} = \mathbf{25.0\%}$$
   即便绝大多数线程（28/32 = 87.5%）只需要执行极短的 4 周期 `else` 路径，整条 Warp 依然被迫为那 4 条线程支付完整的 20 周期 `if` 路径开销，导致 75% 的 ALU 通道周期被掩码浪费！
2. **寄存器文件占用率悬崖分析**：
   总 32 位寄存器数 $= \frac{128 \times 1024\text{ B}}{4\text{ B}} = 32,768$ 个。
   - **初版（28 寄存器/线程）**：
     每 Warp 占用 $32 \times 28 = 896$ 个寄存器；
     $$N_{\text{warps, 1}} = \min\!\left(48,\; \left\lfloor \frac{32768}{896} \right\rfloor\right) = \min(48, 36) = \mathbf{36\text{ Warps}} \implies \text{Occupancy} = \frac{36}{48} = \mathbf{75.0\%}$$
   - **循环展开后（40 寄存器/线程）**：
     每 Warp 占用 $32 \times 40 = 1,280$ 个寄存器；
     $$N_{\text{warps, 2}} = \min\!\left(48,\; \left\lfloor \frac{32768}{1280} \right\rfloor\right) = \min(48, 25) = \mathbf{25\text{ Warps}} \implies \text{Occupancy} = \frac{25}{48} \approx \mathbf{52.1\%}$$
   **结论**：若该核函数原本就处于访存延迟敏感区，活跃 Warp 数从 36 暴跌至 25 可能导致 SM 无法完全隐藏 DRAM 延迟，从而使激进循环展开反而降低整体吞吐（这也是 CUDA 中常需权衡 `__launch_bounds__` 限制寄存器用量的原因）。
{% enddetails %}

{% details 自测题 3：Roofline 带宽瓶颈诊断与 `sinx` 算术强度计算 %}
**题目**：回到本讲贯穿始终的 `sinx(N, terms, x, result)` 程序（单精度 `float` 数组，$N = 10^8$，远大于所有缓存容量）。假设运行在一颗现代 GPU 上：峰值单精度算力 $P_{\text{peak}} = 10\text{ TFLOP/s}$，显存带宽 $B_{\text{mem}} = 1\text{ TB/s}$。
1. 计算该 GPU 的 Roofline 脊点 $\text{AI}^*$。
2. 对每个数组元素 `x[i]`，`sinx` 从主存读取 `x[i]`（4 B）并最终写回 `result[i]`（4 B），中间所有 `value`、`numer`、`denom` 均驻留在寄存器内不访问主存。假设初始化消耗 2 次浮点运算，内层 `for (int j=1; j<=terms; j++)` 每次迭代执行 6 次浮点运算（若忽略整数转浮点开销）。请问至少需要展开多少项 `terms`，该程序才能从**带宽受限**转变为**计算受限**？
3. 若 `terms = 3`，该程序在此 GPU 上的理论最高可达算力与计算单元利用率各是多少？此时增加更多线程块以增强延迟隐藏能否提高速度？

**解析与推导**：
1. **硬件脊点**：
   $$\text{AI}^* = \frac{P_{\text{peak}}}{B_{\text{mem}}} = \frac{10 \times 10^{12}\text{ FLOP/s}}{1 \times 10^{12}\text{ B/s}} = \mathbf{10\text{ FLOP/B}}$$
2. **转变至计算受限所需的最小 `terms`**：
   每个元素的片外访存量为 $4\text{ B (load)} + 4\text{ B (store)} = 8\text{ B}$；总浮点运算次数为 $2 + 6 \cdot \text{terms}$。因此算术强度为：
   $$\text{AI}(\text{terms}) = \frac{2 + 6 \cdot \text{terms}}{8}$$
   令 $\text{AI}(\text{terms}) \ge \text{AI}^* = 10$：
   $$2 + 6 \cdot \text{terms} \ge 80 \implies 6 \cdot \text{terms} \ge 78 \implies \text{terms} \ge \mathbf{13}$$
   也就是说，只有当泰勒级数展开至少 **13 项**时，`sinx` 才具备足够高的算术强度，得以摆脱显存带宽束缚、真正跑满 10 TFLOP/s 的算力！
3. **当 `terms = 3` 时的性能上限**：
   - 算术强度：$\text{AI}(3) = \frac{2 + 6 \times 3}{8} = \frac{20}{8} = 2.5\text{ FLOP/B} < 10\text{ FLOP/B}$（严格处于**带宽受限区**）；
   - 理论最高可达算力：$P_{\text{attained}} = 2.5\text{ FLOP/B} \times 1\text{ TB/s} = \mathbf{2.5\text{ TFLOP/s}}$；
   - 计算单元利用率：$\eta = \frac{2.5}{10} = \mathbf{25\%}$；
   - **优化判断**：只要已有足够线程打满 1 TB/s 显存总线，继续增加并发线程数以隐藏延迟**完全无法提速**——唯一的加速途径是减少片外字节搬运（例如采用半精度 `fp16` 将访存减半至 4 B/元素，或将 `sinx` 与上下游算子进行 **Kernel Fusion 算子融合**，避免中间结果写回主存）。
{% enddetails %}
