本讲对应 CMU 15-418/15-618（Fall 2026）第 23 讲讲义 **Heterogeneous Parallelism and Hardware Specialization**（共 53 页幻灯片）。前序课程主要围绕同构多核体系结构展开，假设芯片上的所有处理器核心具有完全相同的微架构与性能特征；然而在功耗受限、能耗成本飙升的现代计算时代，单纯堆砌同构通用核心已难以为继。本讲从资源受限下的 Amdahl 定律（Hill & Marty 2008）出发，系统覆盖桌面、移动端与超级计算机中的异构硬件演进、AI 数据中心能耗危机与芯片热力学边界、硬件专用化能效收益、大语言模型推理的异构调度挑战、效率与可编程性的权衡光谱、异构设计陷阱以及减少数据搬运能耗的核心原则。

## 一、课程引入与资源受限下的 Amdahl 定律（Slides 01–09）

### Slide 01 · 课程标题：异构并行性与硬件专用化

![Slide 01：课程标题与授课信息](/assets/slides/20_heterogeneity/slide-01.jpg)

- **第 23 讲（Lecture 23）**：异构并行性与硬件专用化（Heterogeneous Parallelism and Hardware Specialization）
- **课程名称**：并行计算机体系结构与编程（Parallel Computer Architecture and Programming）
- **课程编号与学期**：CMU 15-418/15-618，2026 年秋季学期（Fall 2026）

### Slide 02 · 学习目标

![Slide 02：本讲四个核心学习目标](/assets/slides/20_heterogeneity/slide-02.jpg)

本讲旨在帮助读者掌握以下四项能力：

- **刻画异构并行程序的特征**：描述真实世界中呈现异构特性的并行程序在并行度、控制流与访存模式上的差异。
- **解释硬件如何利用并行程序特征**：阐述处理器微架构与专用加速器设计如何针对性利用上述程序特征。
- **识别异构执行的收益**：从加速比、芯片面积效率与能效等维度理解异构计算的实际优势。
- **分析基于 Amdahl 定律计算的局限性**：审视传统 Amdahl 定律在固定芯片资源约束下的假设缺陷及其扩展形式。

### Slide 03 · 采购新计算机的情境引入

![Slide 03：情境过渡页——你需要购买一台新计算机](/assets/slides/20_heterogeneity/slide-03.jpg)

- **情境引入**：你需要购买一台新计算机……（You need to buy a new computer…）

### Slide 04 · 处理器选型对比：4 核大核 vs. 16 核小核

![Slide 04：Processor A（4 核大核）与 Processor B（16 核小核）对比图](/assets/slides/20_heterogeneity/slide-04.jpg)

假设你需要购买一套计算机系统，在芯片总面积相同、系统其余所有部件（内存、存储、外设等）完全一致的前提下，面临两款处理器方案：

| 处理器方案 | 芯片拓扑示意 | 核心数量 | 单核串行性能 |
| :--- | :--- | :---: | :---: |
| **Processor A** | 2 × 2 网格排列的大核 | 4 核 | 每个核心具有串行性能 $P$ |
| **Processor B** | 4 × 4 网格排列的小核 | 16 核 | 每个核心具有串行性能 $P/2$ |

- 系统其余所有组件完全相同（All other components of the system are equal）。
- **核心问题**：你会选择哪一款？（Which do you pick?）

### Slide 05 · 重温经典 Amdahl 定律

![Slide 05：经典 Amdahl 定律公式与假设条件](/assets/slides/20_heterogeneity/slide-05.jpg)

重温经典 Amdahl 定律的加速比公式：

$$\text{speedup}(f, n) = \frac{1}{(1 - f) + \frac{f}{n}}$$

- $f$ = 程序中可并行化部分所占的比例（fraction of program that is parallelizable）
- $n$ = 并行处理器的数量（parallel processors）
- **前提假设**：可并行化的计算工作能够完美、均匀地分配到 $n$ 个能力完全相同的处理器上执行（Parallelizable work distributes perfectly onto $n$ processors of equal capability）。

### Slide 06 · 资源受限下的对称多核 Amdahl 定律（Hill & Marty 2008）

![Slide 06：以总芯片资源和单核资源改写的 Amdahl 定律](/assets/slides/20_heterogeneity/slide-06.jpg)

在固定芯片资源上限（例如芯片上总晶体管数量）的约束下，将 Amdahl 定律改写为关于 $f$、$n$、$r$ 的更一般形式（相对于仅拥有 1 单位资源的单核处理器 $n = 1$，假设 $\text{perf}(1) = 1$）：

$$\text{speedup}(f, n, r) = \frac{1}{\frac{1 - f}{\text{perf}(r)} + \frac{f}{\text{perf}(r) \cdot \frac{n}{r}}}$$

- $f$ = 程序中可并行化部分的比例
- $n$ = 芯片总处理资源预算（例如芯片上的总晶体管资源）
- $r$ = 分配给每个处理核心的资源量（芯片上共可构建 $n / r$ 个对称核心，每个核心具备串行性能 $\text{perf}(r)$）
- **右侧标注**：关于 $f, n, r$ 的更一般形式 Amdahl 定律（More general form of Amdahl's Law in terms of $f, n, r$）。
- **图示中的两个示例（$n = 16$）**：
  - **Processor A**：$r_A = 4$（芯片划分为 4 个面积为 4 单位的大核）
  - **Processor B**：$r_B = 1$（芯片划分为 16 个面积为 1 单位的小核）
- *参考文献：[Hill and Marty 08]*

### Slide 07 · 对称多核加速比曲线（n = 16 与 n = 256）

![Slide 07：Hill & Marty 08 对称多核在不同资源分配 r 下的加速比曲线](/assets/slides/20_heterogeneity/slide-07.jpg)

两幅曲线图展示了在固定总资源 $n$ 下，对称多核处理器相对于基准单核（$n = 1$）的加速比随单核资源 $r$（以基本核心等价单元 BCE 为单位）的变化规律：

- **图 (a) 对称多核，最多 16 核（Symmetric, $n = 16$）**：横轴为 $r \in \{1, 2, 4, 8, 16\}$ BCE，纵轴为 $\text{Speedup}_{\text{symmetric}}$（范围 2 到 16）。
- **图 (b) 对称多核，最多 256 核（Symmetric, $n = 256$）**：横轴为 $r \in \{1, 2, 4, 8, 16, 32, 64, 128, 256\}$ BCE，纵轴为 $\text{Speedup}_{\text{symmetric}}$（范围 0 到 250）。
- **五条工作负载曲线图例**：
  - 红色实线：$f = 0.999$
  - 橙色点线：$f = 0.99$
  - 绿色点划线：$f = 0.975$
  - 紫色虚线：$f = 0.9$
  - 蓝色实线：$f = 0.5$
- **图表解读要点**：
  - 横轴 $= r$：越靠左代表芯片采用越多小核，越靠右代表采用越少但更“胖”的大核。
  - 每条曲线对应一种不同并行度 $f$ 的工作负载。
  - 每张图展示了在总芯片资源保持不变（每张图 $n$ 为常数）的前提下，性能随核心资源分配策略的变化趋势。
  - 单核性能函数建模为 Pollack 平方根法则：$\text{perf}(r) = \sqrt{r}$。
  - 从曲线可见：当 $f = 0.999$ 时最优点在最左侧 $r = 1$（全小核）；而当串行比例增大（如 $f = 0.5$ 或 $0.9$）时，曲线峰值向右移动，需要更大的核心以缓解串行瓶颈，但当所有核都变大至 $r = n$（单大核）时，所有曲线汇聚于 $\sqrt{n}$（即 $n = 16$ 时为 4，$n = 256$ 时为 16）。
- *图片来源：[Figure credit: Hill and Marty 08]*

### Slide 08 · 非对称处理核心集合模型

![Slide 08：非对称多核芯片结构示意与加速比公式](/assets/slides/20_heterogeneity/slide-08.jpg)

与其让芯片上的所有核心都变得同样庞大，不如采用**非对称处理核心集合（Asymmetric set of processing cores）**：

- **示例（$n = 16$）**：
  - 芯片左上角配置 **1 个大核**：分配资源 $r = 4$；
  - 芯片其余区域配置 **12 个小核**：每个核心分配资源 $r = 1$（总资源 $4 + 12 \times 1 = 16$）。
- **非对称异构处理器加速比公式**（总资源为 $n$ 的异构处理器，相对于仅拥有 1 单位资源的单核处理器 $n = 1$）：

$$\text{speedup}(f, n, r) = \frac{1}{\frac{1 - f}{\text{perf}(r)} + \frac{f}{\text{perf}(r) + (n - r)}}$$

- **分母并行项标注（红字说明）**：并行阶段由 **1 个性能为 $\text{perf}(r)$ 的大核处理器** 加上 **$(n - r)$ 个性能为 $\text{perf}(1) = 1$ 的小核处理器**共同协作完成，因此并行总吞吐量为 $\text{perf}(r) + (n - r)$；而串行阶段仅运行在唯一的大核上，速度为 $\text{perf}(r)$。
- *参考文献：[Hill and Marty 08]*

### Slide 09 · 对称多核与非对称多核加速比对比

![Slide 09：Hill & Marty 08 对称多核 (a)(b) 与非对称多核 (c)(d) 加速比全景对比](/assets/slides/20_heterogeneity/slide-09.jpg)

本页将上一页的非对称架构与对称架构置于同一坐标系下对比（均相对于 $n = 1$ 单核加速比，五条曲线依旧对应 $f = 0.999, 0.99, 0.975, 0.9, 0.5$）：

- **上方两图 (a) 与 (b)（对称架构，$n = 16$ 与 $n = 256$）**：
  - 横轴表示分配给芯片上**所有核心**的资源 $r$（左侧为多小核，右侧为少大核）。
- **下方两图 (c) 与 (d)（非对称架构，$n = 16$ 与 $n = 256$）**：
  - 横轴表示分配给芯片上**唯一一个大核**的资源 $r$（假设其余 $n - r$ 个核心均为 $r = 1$ 的小核）。
  - 图 (c) 中在 $r = 4$ 处画有一条黑色竖线并标注 **(chip from prev. slide)**，对应 Slide 08 中 1 个 $r = 4$ 大核 + 12 个 $r = 1$ 小核的芯片配置。
- **核心对比结论**：
  - 在 $n = 256$ 的大规模芯片上，差异尤为悬殊：例如在 $f = 0.99$（橙色点线）下，对称架构最高加速比不足 80 倍，而非对称架构在给单个大核分配 $r \approx 32\text{--}64$ BCE 时，加速比飙升至超过 160 倍；即便在 $f = 0.975$（绿色点划线）和 $f = 0.9$（紫色虚线）下，非对称架构的峰值加速比也几乎达到对称架构的 2 倍以上。
- *数据来源：[Source: Hill and Marty 08]*

## 二、现实工作负载与跨平台异构处理器演进（Slides 10–21）

### Slide 10 · 异构处理的核心洞察：为任务匹配最合适的工具

![Slide 10：现实应用的异构负载特征与异构处理核心思想](/assets/slides/20_heterogeneity/slide-10.jpg)

**观察（Observation）**：绝大多数“真实世界”的应用程序都具有复杂且混合的工作负载特征 *：

| 适合吞吐型 / 专用硬件的成分 | 适合延迟优化通用核心的成分 |
| :--- | :--- |
| 存在能够被大规模广泛并行化的组件 | 同时也存在难以并行化的组件 |
| 存在适合宽 SIMD 向量化执行的组件 | 同时也存在不适合宽 SIMD 的组件（存在控制流发散，divergent control flow） |
| 存在数据访问模式高度可预测的组件 | 同时也存在访存不可预测、但可能具备良好缓存局部性的组件 |

- **核心思想（Idea）**：最高效的处理器必然是多种异构计算资源的组合——“**为每项任务选用最高效的工具**（use the most efficient tool for the job）”。
- *注脚（\*）：你在完成本课程大作业项目的过程中，大概率也会观察到同样的现象（You will likely make a similar observation during your projects）。*

### Slide 11 · 桌面级混合架构：Intel Core i9-14900K（Raptor Lake）硅片布局

![Slide 11：Intel Core i9-14900K (Raptor Lake) 芯片显微布局标注图](/assets/slides/20_heterogeneity/slide-11.jpg)

本页展示了桌面级异构混合架构处理器 **Intel Core i9-14900K（代号 Raptor Lake）** 的硅片显微布局图，清晰呈现了单颗芯片上多种异构功能区域的物理排布：

- **左侧（绿色区域）**：**Uncore**（非核心区域，包含内存控制器、PCIe I/O 与系统代理等）。
- **中左上下两侧（深蓝色区域）**：**8 个高性能 P-core**（上下各排布 4 个大型高性能核心，面向低延迟串行与复杂乱序执行）。
- **中右上下两侧（暗红色区域）**：**4 组 `4x E-core Cluster`**（共 16 个高能效 E-core，上下各排布 2 组；从硅片面积可见，一整组 4 核 E-core 集群的面积仅与单个 P-core 大致相当）。
- **中部水平贯通区（黄色区域）**：**36 MB 共享 L3 缓存与环形总线（36 MB Shared L3 Cache + Ringbus）**，将所有 P-core、E-core 集群与核显互联。
- **最右侧（品红色区域）**：**Xe-LP iGPU**（片上集成低功耗图形处理器）。
- *图片来源：`https://www.techpowerup.com/review/intel-core-i9-14900k/2.html`*

### Slide 12 · 更高程度的异构化：引入独立 GPU

![Slide 12：CPU + 集成显卡 + PCIe 独立 GPU 的典型 PC 异构系统架构框图](/assets/slides/20_heterogeneity/slide-12.jpg)

在多核 CPU 与集成显卡的基础上引入独立 GPU，形成更深层次的系统级异构：

- **电源与调度策略**：
  - 除非运行图形密集型（或计算密集型）应用程序，否则保持高功耗的独立 GPU 处于休眠/关闭状态；
  - 使用低功耗的片上集成显卡处理基础图形显示、窗口管理器与桌面 UI 渲染。
- **系统互联架构框图解析**：
  - **CPU 处理器芯片内部**：由 **环形互连（Ring interconnect）** 将 **CPU Core 0 … CPU Core 3**、**Gen9 Graphics（集成显卡）**、**8 MB L3 缓存** 以及 **内存控制器（Memory controller）** 串联在一起；内存控制器外接 **DDR3 系统主存**。
  - **独立显卡子系统**：**高端独立 GPU（AMD 或 NVIDIA）** 通过 **PCIe x16 总线**与 CPU 环形互连通信，并独享高速高带宽的 **DDR5（GDDR5）显存**。

### Slide 13 · 2011 款 15 英寸 MacBook Pro 主板拆解（双 GPU 架构）

![Slide 13：2011 款 15 英寸 MacBook Pro 主板 iFixit 拆解照片](/assets/slides/20_heterogeneity/slide-13.jpg)

本页以 2011 款 15 英寸 MacBook Pro 的主板实物拆解为例，展示消费级笔记本中的双 GPU 异构硬件：

- **橙色方框标注**：独立 **AMD Radeon HD GPU**（高算力图形处理器芯片）。
- **黄色方框标注**：**四核 Intel Core i7 CPU**（芯片内部已集成核显 GPU）。
- 系统可根据负载在核显与独显之间动态切换，以平衡续航与图形性能。
- *图片来源：iFixit 拆解报告（From ifixit.com teardown）*

### Slide 14 · 移动端异构处理器：NVIDIA Tegra X1 与 Apple A9

![Slide 14：NVIDIA Tegra X1 与 Apple A9 移动端异构 SoC 硅片显微图](/assets/slides/20_heterogeneity/slide-14.jpg)

移动端处理器在极其受限的功耗与面积预算下，广泛采用多级异构 SoC（片上系统）设计：

- **左侧：NVIDIA Tegra X1**
  - **4 个 ARM Cortex-A57 CPU 核心**（图中央偏下黄色标记的四个较大核），面向高性能应用执行；
  - **4 个低性能（低功耗）ARM Cortex-A53 CPU 核心**（图中央偏上黄色标记的四个较小核），负责轻量级后台与省电任务；
  - **1 个 Maxwell SMM（含 256 个“CUDA”核心）**（芯片左右两侧占据绝大部分硅片面积的规整绿色矩阵阵列）。
- **右侧：Apple A9**
  - **双核 64 位 CPU**（右下角蓝框标注 `Dual Core Twister CPU`）；
  - **共享 L3 缓存**（中下方 `L3 Cache` 规整 SRAM 阵列）；
  - **PowerVR GT6700（6“核”）GPU**（芯片上半部分及中右绿框标注 `GPU Core Pair 1&2`、`GPU Core Pair 3&4`、`GPU Core Pair 5&6` 以及 `GPU Shared Logic` 共享逻辑单元）。
- *A9 硅片图片来源：Chipworks，引自 AnandTech 评测文章 `http://www.anandtech.com/show/9686/the-apple-iphone-6s-and-iphone-6s-plus-review/3`*

### Slide 15 · 超级计算机中的异构处理：Roadrunner

![Slide 15：洛斯阿拉莫斯国家实验室 Roadrunner 异构超级计算机](/assets/slides/20_heterogeneity/slide-15.jpg)

异构处理同样是超级计算机突破算力壁垒的核心路径，以**洛斯阿拉莫斯国家实验室（Los Alamos National Laboratory）的 Roadrunner** 为里程碑：

- **历史地位**：2008 年全美最快的超级计算机，全球首台突破千万亿次浮点运算（Petaflop）大关的超算，峰值达 **1.7 PFLOPS**。
- **架构独特性**：在当时极为独特地采用了两种不同类型的处理单元——以 **IBM Cell 处理器**作为“加速器”以实现所需的计算密度：
  - **6,480 颗 AMD Opteron 双核 CPU**（共计 12,960 个核心）；
  - **12,970 颗 IBM Cell 处理器**（每颗 Cell 包含 1 个主 CPU 核心 + 8 个协处理加速核心，共计 116,640 个核心）；
  - **整机功耗**：**2.4 兆瓦（2.4 MWatt）**，大约相当于 2,400 个美国普通家庭的用电量。

### Slide 16 · GPU 加速的超级计算：Oak Ridge Titan

![Slide 16：橡树岭国家实验室 Titan 超级计算机硬件配置与运营成本](/assets/slides/20_heterogeneity/slide-16.jpg)

进入 GPU 通用加速超算时代，以**橡树岭国家实验室的 Titan** 为代表：

- **系统规模**：
  - **18,688 颗 AMD Opteron 16 核 CPU**
  - **18,688 块 NVIDIA Tesla K20X GPU**
  - **710 TB 系统内存（RAM）**
- **建造成本与能耗账单**：
  - 估算整机造价：**9700 万美元（\$97M）**
  - 估算**每年**电力与运行成本：**约 900 万美元（~ \$9M）** *（运行约十年电费就接近整机造价）
- *数据来源：\* Source: NPR*

### Slide 17 · 众核加速器：Intel Xeon Phi（Knights Landing）

![Slide 17：Intel Xeon Phi Knights Landing 72 核硅片图](/assets/slides/20_heterogeneity/slide-17.jpg)

另一条面向超算加速的众核路线——**Intel Xeon Phi（代号 Knights Landing）**：

- **核心配置**：芯片上集成 **72 个“简单”x86 核心**（主频 1.1 GHz，微架构衍生自低功耗的 Intel Atom 核心）。
- **并行与向量能力**：支持 **16 路宽向量指令（AVX-512）**，每个核心支持 **4 路硬件多线程**（共 288 硬件线程）。
- **定位**：专门定位于面向超级计算应用的众核加速器。
- 图中展示的硅片显微照清晰呈现出高度规整的二维网格阵列（36 个双核瓦片 Tile 矩阵），与复杂乱序大核截然不同。

### Slide 18 · Top500（2025 年秋）超算异构架构全景

![Slide 18：Top500.org 2025 年秋季榜单前七名超算的异构加速器标注](/assets/slides/20_heterogeneity/slide-18.jpg)

根据 **Top500.org 2025 年秋季（Fall 2025）榜单**，全球顶尖超级计算机几乎清一色采用异构加速架构（前六名全部依赖 GPU 加速，第七名采用带矢量扩展的众核 ARM）：

| 排名 | 超算系统与部署机构 | 核心架构与加速器标注 | 总核心数 | $R_{\max}$ (PFlop/s) | $R_{\text{peak}}$ (PFlop/s) | 功耗 (kW) |
| :---: | :--- | :--- | ---: | ---: | ---: | ---: |
| 1 | **El Capitan**（美国 DOE/NNSA/LLNL） | HPE Cray EX255a, AMD 第 4 代 EPYC 24C 1.8GHz + **AMD Instinct MI300A（AMD GPU）** | 11,340,000 | 1,809.00 | 2,821.10 | 29,685 |
| 2 | **Frontier**（美国 DOE/SC/橡树岭国家实验室） | HPE Cray EX235a, AMD 第 3 代 EPYC 64C 2GHz + **AMD Instinct MI250X（AMD GPU）** | 9,066,176 | 1,353.00 | 2,055.72 | 24,607 |
| 3 | **Aurora**（美国 DOE/SC/阿贡国家实验室） | HPE Cray EX, Intel Xeon CPU Max 9470 52C 2.4GHz + **Intel Data Center GPU Max（Intel GPU）** | 9,264,128 | 1,012.00 | 1,980.01 | 38,698 |
| 4 | **JUPITER Booster**（德国 EuroHPC/FZJ） | BullSequana XH3000, GH Superchip 72C 3GHz + **NVIDIA GH200 Superchip（NVIDIA GPU）** | 4,801,344 | 1,000.00 | 1,226.28 | 15,794 |
| 5 | **Eagle**（美国 Microsoft Azure） | Microsoft NDv5, Xeon Platinum 8480C 48C 2GHz + **NVIDIA H100（NVIDIA GPU）** | 2,073,600 | 561.20 | 846.84 | — |
| 6 | **HPC6**（意大利 Eni S.p.A.） | HPE Cray EX235a, AMD 第 3 代 EPYC 64C 2GHz + **AMD Instinct MI250X（AMD GPU）** | 3,143,520 | 477.90 | 606.97 | 8,461 |
| 7 | **Supercomputer Fugaku**（日本 RIKEN） | A64FX 48C 2.2GHz（**48 核带向量扩展 ARM 处理器**） | 7,630,848 | 442.01 | 537.21 | 29,899 |

### Slide 19 · Green500（2018 年秋）最具能效超算榜单

![Slide 19：Green500 2018 年秋季能效排行榜前六名](/assets/slides/20_heterogeneity/slide-19.jpg)

**Green500** 追踪全球最具能效的超级计算机，核心评价指标为每瓦特浮点运算速率（**MFLOPS/W**，表格列单位为 **GFlops/watts**）。在 **2018 年秋季榜单**中，排名前六的系统全部依赖异构加速器（表中红框标出）：

| Green500 排名 | TOP500 排名 | 超算系统（国家/机构） | 红框标注加速器 | 核心数 | $R_{\max}$ (TFlop/s) | 功耗 (kW) | 能效 (GFlops/W) |
| :---: | :---: | :--- | :--- | ---: | ---: | ---: | ---: |
| 1 | 375 | **Shoubu system B**（日本 RIKEN） | **ZettaScaler-2.2**（PEZY-SC2 众核加速器） | 953,280 | 1,063.3 | 60 | 17.604 |
| 2 | 374 | **DGX SaturnV Volta**（美国 NVIDIA） | **NVIDIA DGX-1 Volta36**（Tesla V100） | 22,440 | 1,070.0 | 97 | 15.113 |
| 3 | 1 | **Summit**（美国橡树岭国家实验室） | **NVIDIA Volta GV100** | 2,397,824 | 143,500.0 | 9,783 | 14.668 |
| 4 | 7 | **AI Bridging Cloud Infrastructure (ABCI)**（日本 AIST） | **NVIDIA Tesla V100 SXM2** | 391,680 | 19,880.0 | 1,649 | 14.423 |
| 5 | 22 | **TSUBAME3.0**（日本东京工业大学） | **NVIDIA Tesla P100 SXM2** | 135,828 | 8,125.0 | 792 | 13.704 |
| 6 | 2 | **Sierra**（美国 DOE/NNSA/LLNL） | **NVIDIA Volta GV100** | 1,572,480 | 94,640.0 | 7,438 | 12.723 |

- *数据来源：Green500 Fall 2018 rankings*

### Slide 20 · Green500（2026 年 6 月）最具能效超算榜单

![Slide 20：Green500 2026 年 6 月能效排行榜前五名](/assets/slides/20_heterogeneity/slide-20.jpg)

对比八年后的 **Green500 2026 年 6 月（June 2026）榜单**，顶尖超算能效跃升超过 4 倍（突破 **73 GFlops/W**），前四名更是被 **ARM Grace CPU + Hopper GPU** 的紧耦合超级芯片（NVIDIA GH200）全面包揽：

| Green500 排名 | TOP500 排名 | 超算系统（国家/机构） | 红框标注加速平台 | 核心数 | $R_{\max}$ (PFlop/s) | 功耗 (kW) | 能效 (GFlops/W) |
| :---: | :---: | :--- | :--- | ---: | ---: | ---: | ---: |
| 1 | 445 | **KAIROS**（法国 CALMIP / 图卢兹大学 - CNRS） | BullSequana XH3000, **NVIDIA GH200 Superchip** | 13,056 | 3.05 | 46 | 73.282 |
| 2 | 192 | **ROMEO-2025**（法国 ROMEO HPC 中心） | BullSequana XH3000, **NVIDIA GH200 Superchip** | 47,328 | 9.86 | 160 | 70.912 |
| 3 | 250 | **Levante GPU extension**（德国 DKRZ） | BullSequana XH3000, **NVIDIA GH200 Superchip** | 35,904 | 6.75 | 110 | 69.426 |
| 4 | 238 | **Isambard-AI phase 1**（英国布里斯托大学） | HPE Cray EX254n, NVIDIA Grace 72C + **NVIDIA GH200** | 34,272 | 7.42 | 117 | 68.835 |
| 5 | 312 | **Otus (GPU only)**（德国帕德博恩大学 PC2） | ThinkSystem SD665-N V3, **AMD EPYC 9655 + NVIDIA H100 SXM5 80GB** | 19,440 | 4.66 | — | 68.177 |

- *数据来源：Green500 June 2026 rankings*

### Slide 21 · 研究探索：ARM + GPU 超算（Mont-Blanc 项目）

![Slide 21：巴塞罗那超算中心 Mont-Blanc 项目——ARM CPU + CUDA GPU 开发板](/assets/slides/20_heterogeneity/slide-21.jpg)

Slide 20 中 Grace ARM + Hopper GPU 的成功，早在十余年前的学术界研究中就已埋下伏笔：

- **观察**：超级计算应用中承担繁重计算任务的是工作负载里的**数据并行部分**（data-parallel part）：
  - 对极其厚重、高功耗的串行性能“巨核”（“beefy” sequential performance cores）的需求显著下降。
- **核心思路**：采用高能效的移动/嵌入式基础模块来构建超级计算机：
  - **ARM CPU**（负责控制流与任务调度）+ **GPU 核心**（作为主计算引擎）。
- **代表项目**：巴塞罗那超级计算中心（Barcelona Supercomputing Center）主导的 **Mont-Blanc 项目**（`www.montblanc-project.eu`）。
- **右下配图**：**SECO 硬件开发套件（SECO Hardware Development Kit）** 实物图，开发板上清晰分离为左侧带散热风扇的 **CUDA GPU** 模块与右侧低功耗的 **Tegra ARM CPU** 模块。

## 三、能耗受限计算与芯片功耗热力学边界（Slides 22–27）

### Slide 22 · 能耗受限计算：超算、数据中心与移动设备

![Slide 22：能耗受限计算的三大典型场景](/assets/slides/20_heterogeneity/slide-22.jpg)

现代计算从云端到边缘，全面步入**能耗受限计算**（Energy-constrained computing）时代：

- **超级计算机受能耗制约**：
  - 源于极其庞大的集群物理规模；
  - 受制于高昂的总体运营成本（包括机器供电以及庞大的散热制冷电力）。
- **数据中心受能耗制约**：
  - 迫切需要降低制冷散热成本；
  - 迫切需要缩减机房物理空间需求。
- **移动设备受能耗制约**：
  - 受限于极为有限的电池容量与续航时间；
  - 受限于紧凑机身下的散热能力（heat dissipation）。

### Slide 23 · AI 数据中心的能源危机（基准预测）

![Slide 23：2020-2030 年传统数据中心用电量增长趋势（不含 AI 加速服务器）](/assets/slides/20_heterogeneity/slide-23.jpg)

本页引用国际能源署（IEA）2025 年报告 *Energy and AI Report* 的堆叠面积图，展示 **2020 至 2030 年全球数据中心年度用电量**（单位：TWh）的基准增长趋势（暂不含 AI 加速服务器）：

- 图例自下而上依次为：
  - 蓝色：**其他基础设施（Other Infra）**
  - 绿色：**制冷系统（Cooling）**
  - 黄色：**其他 IT 设备（Other IT Equipment）**
  - 橙色：**常规服务器（Servers）**
- 在仅计入这四项常规组成部分的情况下，全球数据中心用电量从 2020 年的约 300 TWh 平缓攀升至 2030 年的约 770 TWh，其中常规服务器占据最大份额。
- *数据来源：International Energy Agency — Energy and AI Report, 2025*

### Slide 24 · AI 数据中心的能源危机（叠加 AI 加速服务器）

![Slide 24：叠加 AI 加速服务器后 2020-2030 年全球数据中心用电量将突破日本全国用电量](/assets/slides/20_heterogeneity/slide-24.jpg)

承接上一页动画步骤，本页在堆叠图最上方叠加了第五层——红色区域的**加速服务器（Accelerated Servers，即 AI GPU/加速器集群）**：

- **爆炸性增速标注**：**AI 服务器用电量以每年 1.7 倍的速度同比暴增（AI servers grow 1.7x year over year）**。
- **惊人量级参照**：图中在 930 TWh 处画有一条黑色虚线并标注 **日本全国总用电量（Power consumption of Japan, 930 TWh）**。叠加 AI 加速服务器后，全球数据中心总用电量将在 **2028 年前后超越日本全国用电量**，并在 2030 年逼近 **1,100 TWh**！
- *数据来源：International Energy Agency — Energy and AI Report, 2025*

### Slide 25 · AI 数据中心功耗构成：全球全量数据中心

![Slide 25：全量数据中心功耗占比条形图（服务器占 60%）](/assets/slides/20_heterogeneity/slide-25.jpg)

本页以水平堆叠百分比条形图拆解**全量数据中心**（All datacentres）的电力去向：

- 图例自左向右依次为：**服务器（Servers，蓝色）**、**存储（Storage，绿色）**、**网络（Network，黄色）**、**制冷（Cooling，橙色）**、**其他（Other，红色）**。
- 在全球**全量数据中心**平均水平下：
  - **服务器**消耗了 **60%** 的电力；
  - **存储**约占 **5%**（60%–65%）；
  - **网络**约占 **5%**（65%–70%）；
  - **制冷**约占 **20%**（70%–90%）；
  - **其他设施**约占 **10%**（90%–100%）。
- *数据来源：International Energy Agency — Energy and AI Report, 2025*

### Slide 26 · AI 数据中心功耗构成：超大规模设施与软件栈低效

![Slide 26：超大规模数据中心与全量数据中心功耗对比（服务器高达 75%）](/assets/slides/20_heterogeneity/slide-26.jpg)

承接上一页，本页在上方新增了**超大规模数据中心**（Hyperscale）的功耗拆分条形图，并与全量数据中心直接对比：

- 在**超大规模数据中心**（Hyperscale）中，基础设施 PUE 已被优化到极致：
  - 制冷（橙色）与“其他”（红色）占比大幅压缩至合计仅约 13%；
  - **服务器本身消耗了高达 75% 的总电力**（存储约占 7%，网络约占 5%）。
- **核心红色结论**：**低效存在于计算栈内部（The inefficiency lives in the stack.）**。换言之，外围供电与制冷的优化空间已近极限，真正的节能主战场在芯片架构、系统软件与并行算法栈之中。
- *数据来源：International Energy Agency — Energy and AI Report, 2025*

### Slide 27 · 芯片功耗的四级物理与时间边界

![Slide 27：移动芯片允许功耗随任务持续时间递减的四级阶梯曲线](/assets/slides/20_heterogeneity/slide-27.jpg)

- **移动计算中的普遍规律**：一项任务运行的时间越长，处理器被允许消耗的功率就越低（the longer a task runs, the less power it can use）。
  - 芯片功耗首先受限于产生的热量——追求高能效远不只为了延长电池续航！
- **功率（Power）随时间（Time）递减的四级阶梯边界**：
  1. **电气上限（Electrical limit，极短时间）**：供电电路能输送给芯片的最大瞬时功率。
  2. **裸片结温上限（Die temp / junction temp, $T_j$，短时间）**：超过该温度阈值后芯片将出现逻辑不可靠或损坏；芯片只能在极短时间内高功率运行，直至升温触及 $T_j$ 而被迫降频。
  3. **外壳温度上限（Case temp，中等时长）**：此时芯片本身仍处于安全工作温度，但热量持续传导至机身外壳，导致移动设备烫手、用户无法舒适握持。
  4. **电池续航上限（Battery life，长时间运行）**：此时芯片和机身外壳都处于凉爽状态，但为了维持长续航，必须进一步压低稳态功耗。
- **右下灰色信息框（典型设备电池容量参照）**：
  - iPhone 6 电池：**7 瓦时（7 watt-hours）**
  - 9.7 英寸 iPad Pro 电池：**28 瓦时（28 watt-hours）**
  - 15 英寸 MacBook Pro 电池：**99 瓦时（99 watt-hours）**
- *致谢：改编自 M. Shebanow 在 HPG 2013 主题演讲的原始幻灯片（Slide credit: adopted from original slide from M. Shebanow: HPG 2013 keynote）。*

## 四、硬件专用化的能效收益与实际案例（Slides 28–38）

### Slide 28 · 计算专用化的能效收益与通用处理器能耗占比

![Slide 28：GPU 与 ASIC 相对 CPU 的能效经验法则及通用处理器能耗饼图](/assets/slides/20_heterogeneity/slide-28.jpg)

**经验法则（Rules of thumb）**：与运行在通用 CPU 上的高质量 C 代码相比：

- **吞吐量最大化处理器架构（如 GPU 核心）**：
  - 在**每瓦特性能**（perf / watt）上可获得约 **10 倍**（~10×）的提升；
  - *前提假设*：代码能良好映射到宽数据并行执行模型，且受限于计算（compute bound）。
- **固定功能 ASIC（专用集成电路，Application-Specific Integrated Circuit）**：
  - 在**每瓦特性能**上可逼近 **100 至 1000 倍**（100–1000×）甚至更高的提升；
  - *前提假设*：代码受限于计算，且并非单纯的浮点算术运算（例如可采用定制位宽定点或专用逻辑）。
- **右下能耗饼图解读（Efficient Embedded Computing [Dally et al. 08]，Eric Chung 制图）**：
  为什么专用硬件能带来百倍至千倍的能效飞跃？通用处理器执行指令时的能耗分布给出了答案：
  - **指令供给（Instruction supply，红）**：**42%**（取指、译码、分支预测等）
  - **数据供给（Data supply，蓝）**：**28%**（寄存器堆与缓存读写）
  - **时钟与控制（Clock and Control，紫）**：**24%**
  - **实际算术运算（Arithmetic，绿）**：仅占 **6%**！
  通用处理器将高达 **94%** 的能量耗费在维持可编程性的控制与供给开销上，专用硬件正是通过消除这些开销来释放能效红利。
- *文献来源：[Source: Chung et al. 2010, Dally 08]；[Figure credit: Eric Chung]*

### Slide 29 · 硬件专用化的面积效率与能效定量评估（40nm FFT）

![Slide 29：40nm 工艺下 CPU、GPU、FPGA 与 ASIC 执行 FFT 的面积效率与能效对比图](/assets/slides/20_heterogeneity/slide-29.jpg)

本页引用 **Chung et al. (MICRO 2010)** 在 40nm 工艺节点下，对五款代表性硬件执行不同规模 FFT（横轴为数据规模 $\log_2(N)$，从 4 到 20）的定量测评曲线。对比平台包括 **Core i7（CPU）**、**LX760（FPGA）**、**GTX285 与 GTX480（GPUs）** 以及 **定制 ASIC**：

- **上图：面积归一化 FFT 性能（Area-normalized FFT Performance, 40nm）**
  - 纵轴为对数坐标 `Pseudo-GFLOP/s per mm^2`（范围 $0.1$ 到 $>100$）。
  - 曲线层级：Core i7 处于最底端（约 $0.1\text{--}0.4$）；GPU（GTX285/GTX480）与 FPGA（LX760）位于中间层（约 $0.8\text{--}1.5$）；ASIC 高居顶端（约 $200\text{--}400$）。
  - **右侧核心结论**：
    - **ASIC** 仅用约 **1/1000 的芯片面积**即可提供与单个 CPU 核心相同的性能。
    - **GPU 核心**的面积效率比 CPU 核心高出约 **5–7 倍**。
- **下图：FFT 能效（FFT Energy Efficiency, 40nm）**
  - 纵轴为对数坐标 `Pseudo-GFLOPs per J`（范围 $0$ 到 $>100$）。
  - 曲线层级：Core i7 处于最底端（约 $0.3\text{--}0.7$）；GPU 位于约 $2\text{--}4$；FPGA（LX760）位于约 $6\text{--}9$；ASIC 遥遥领先，达到约 $90\text{--}130$。
  - **右侧核心结论**：
    - **ASIC** 仅需约 **1/100 的功耗**即可提供与单个 CPU 核心相同的性能。
- *文献来源：[Chung et al. MICRO 2010]*

### Slide 30 · 提升能效的两类直接收益：更快或更持久

![Slide 30：提升能效的两种产品级收益及 iPhone、Moto X、Ray-Ban Meta 案例](/assets/slides/20_heterogeneity/slide-30.jpg)

提升硬件能效最终转化为两类截然不同但同样宝贵的产品体验收益：

- **收益一：在固定时间窗口内运行得更快（Run faster for a fixed period of time）**
  - 在相同热设计功耗下以更高主频运行、启用更多核心（显著降低关键任务的延迟）；
  - 在同一时刻并行完成更多工作。
- **收益二：在固定性能水平下运行得更持久（Run at a fixed level of performance for longer）**
  - 例如更长时间的高清视频播放；
  - 解锁过去因功耗过高而无法实现的“**始终在线**（always-on）”新功能。
- **底部三个硬件产品案例**：
  - **iPhone（早期）**：语音助手 Siri 必须通过按下实体按键或将手机贴近耳朵才能唤醒，无法持续监听。
  - **Moto X**：能够**始终监听**语音唤醒词 “OK, Google Now”——因为机身内部集成了一颗专门用于检测该音频模式的**低功耗 ASIC 芯片**，无需唤醒耗电的主 CPU。
  - **Ray-Ban Meta 智能眼镜**（右下附智能眼镜与可穿戴 AI 硬件示意）：受限于极其微小的镜腿电池容量，典型综合续航仅约 **3 小时（3hours）**，凸显可穿戴设备上能效设计的严峻挑战。

### Slide 31 · 移动端异构片上系统实例：iPad Air（2013）与 Apple A7

![Slide 31：iPad Air (2013) 主板拆解与 Apple A7 异构片上系统框图](/assets/slides/20_heterogeneity/slide-31.jpg)

以 **2013 款 iPad Air** 为例，无论是整块主板还是核心芯片内部，都高度体现了“专用单元各司其职”的异构设计：

- **Apple A7 处理器内部架构框图**：
  - **双核 64 位 ARM CPU**（Core + Core）；
  - **4 MB 共享 L3 缓存**；
  - **Imagination PowerVR GPU**（红色标注）；
  - **专用视频编解码引擎（Video Encode/Decode）**；
  - **专用图像信号处理器（Image Processor）**。
- **主板上的外围异构组件与存储（iFixit 拆解标注）**：
  - **触控屏控制器（Touchscreen controllers）**
  - **闪存（Flash memory，黄色框）**
  - **DRAM 主存（橙色框）**
  - **Apple A7 处理器（红色框）**
  - **运动协处理器（Motion co-processor，绿色框）**：独立采集并处理加速度计、陀螺仪、指南针等传感器数据，无需频繁唤醒主 CPU。
- *图片来源：Image Credit: ifixit.com*

### Slide 32 · 数据中心功耗成为 AI 推理扩展的瓶颈

![Slide 32：NVIDIA 历代 GPU 单卡功耗飙升与全球/美国数据中心用电量激增双图](/assets/slides/20_heterogeneity/slide-32.jpg)

回到现代 AI 基础设施，本页引用 **PowerWeave（V. Kypriotis et al.）** 与 IEA 2025 数据，通过左右两幅折线图揭示 **数据中心功耗正在成为核心瓶颈（Datacenter Power Is Becoming a Bottleneck）**：

- **左图：单颗 GPU 功耗节节攀升（GPU power is high — Power per GPU TDP, W, by NVIDIA generation）**
  - V100（2017）：**300 W**
  - A100（2020）：**400 W**
  - H100（2022）：**700 W**
  - B200（2024）：**1,000 W**
  - B300（2025）：**1,400 W**
  - Rubin（2026）：**1,800 W**（九年内单卡热设计功耗暴涨 6 倍！）
- **右图：数据中心总能耗爆发式增长（Datacenter energy is exploding — Datacenter electricity use, TWh per year）**
  - **全球数据中心（红色曲线）**：2018 年 **205 TWh** → 2024 年 **415 TWh** → 2030E 预测 **945 TWh** → 2034E 预测 **1,200 TWh**。
  - **美国数据中心（灰色曲线）**：2018 年 **85 TWh** → 2024 年 **183 TWh** → 2030E 预测 **426 TWh**。
- **底部红色警示**：
  - **扩展 AI 推理正受到功耗的严重制约（Scaling AI inference is bottlenecked by power）**。
  - **我们必须让每一瓦特电力都发挥最大价值（We need to make every Watt count）**。
- *文献与数据来源：V. Kypriotis et al., PowerWeave: Unlocking Energy-Efficient ML on GPUs with OS-Level Spatial Power Management. Energy data: IEA, Energy and AI, 2025 (2025 onward projected).*

### Slide 33 · 大语言模型权重规模的巨大跨度与 GPU 混部动机

![Slide 33：主流开源大模型 FP8 权重体积与 NVIDIA B300 288 GB 显存容量对比图](/assets/slides/20_heterogeneity/slide-33.jpg)

现代生产环境中运行的 **AI 模型体积存在天壤之别（Models Come In Vastly Different Sizes）**。本页以对数纵轴柱状图对比了五大厂商（DeepSeek 绿、Meta 灰、OpenAI 紫、Alibaba 粉、Google 黄）多款代表性模型的 **FP8 权重大小**，并以红色虚线标出单卡 **NVIDIA B300 的 288 GB 显存红线**：

| 模型名称 | 所属机构 | FP8 权重体积 | 与单卡 B300（288 GB）显存对比 |
| :--- | :--- | ---: | :--- |
| **DeepSeek V3** | DeepSeek | 671 GB | 超出单卡容量，需多卡并行 |
| **DeepSeek V4** | DeepSeek | 1,000 GB | 超出单卡容量，需多卡并行 |
| **Llama 4 Maverick** | Meta | 400 GB | 超出单卡容量 |
| **Llama 4 Scout** | Meta | 109 GB | 低于单卡显存上限 |
| **gpt-oss-120B** | OpenAI | 120 GB | 低于单卡显存上限 |
| **gpt-oss-20B** | OpenAI | 21 GB | 远小于单卡显存 |
| **Qwen3-235B-A22B** | Alibaba | 235 GB | 可单卡容纳 |
| **Qwen3.6 35B-A3B** | Alibaba | 35 GB | 远小于单卡显存 |
| **Gemma 4** | Google | 30 GB | 远小于单卡显存 |

- **底部核心洞察**：
  - 较小的模型无法填满现代高端 GPU 的庞大显存，且会导致算力严重利用不足（underutilize）；
  - 因此，云运营商通常将多个模型**共置混部**（co-locate）在同一张 GPU 上，以提高硬件利用率并削减空载功耗。
- *来源：V. Kypriotis et al., PowerWeave: Unlocking Energy-Efficient ML on GPUs with OS-Level Spatial Power Management.*

### Slide 34 · LLM 推理异构性挑战（一）：模型架构与最优频率差异

![Slide 34：LLM 推理中 Prefill 与 Decode 的降频降速差异及跨模型最小能耗频率曲线](/assets/slides/20_heterogeneity/slide-34.jpg)

将多种推理负载混部在 GPU 上时，**大语言模型推理呈现出显著的异构性挑战**——第一类来自 **1) 模型架构（Model Architecture）**：

- **左图：同一模型内部（Within a model）——核函数减速比随 GPU 频率变化（Kernel slowdown vs. frequency）**
  - 横轴为 GPU 频率（1000 MHz 至 2000 MHz），纵轴为相对最高频率的减速倍数（Slowdown, 1.0× 至 2.0×）。
  - **预填充阶段 Prefill（计算受限，compute-bound，红色曲线）**：对频率高度敏感，频率从 2000 MHz 降至 1000 MHz 时，执行时间直接放慢至 **2.0×**。
  - **解码阶段 Decode（访存带宽受限，memory-bound，蓝色曲线）**：对核心计算频率极不敏感，频率腰斩至 1000 MHz 时，减速仍仅约 **1.15×**，说明降低计算频率几乎不损延迟却能大幅省电！
- **右图：跨不同模型（Across models）——最小能耗工作频率因模型而异（Min-energy frequency varies by model）**
  - 横轴为频率（250 MHz 至 2000 MHz），纵轴为相对最高频率的能耗百分比（Energy, % of max freq.，55% 至 95% 以上），三条 U 形曲线均先降后升：
  - **Qwen3-8B（绿色）** 与 **Llama-3.1-8B（蓝色）**：能耗最低点位于约 **750 MHz**（能耗降至最高频的 ~62%）；
  - **Qwen3-14B（红色）**：由于参数规模更大、计算密度更高，其最低能耗点右移至约 **1000 MHz**（能耗降至最高频的 ~65%）。
- **核心结论（Takeaway）**：**选择最优的工作频率需要感知模型的内部结构（Choosing the right frequency requires knowing the model's structure）。**
- *来源：V. Kypriotis et al., PowerWeave.*

### Slide 35 · LLM 推理异构性挑战（二）：用户态 SLO 与昼夜流量波动

![Slide 35：不同 LLM 应用的 TTFT/TPOT 延迟预算与 Azure 24 小时请求速率曲线](/assets/slides/20_heterogeneity/slide-35.jpg)

第二类异构性挑战源自 **2) 用户态特征（Userspace Characteristics）**——即不同业务的服务等级目标（SLO）与动态变化的请求流量：

- **左图：差异化的 SLO（Different SLOs — SLOs vary by workload）**
  纵轴为对数刻度的延迟预算（Latency budget, ms），分别对比了**首字延迟 TTFT**（红色）与**单 Token 生成耗时 TPOT**（蓝色）：

  | 业务场景 | TTFT 延迟预算 | TPOT 延迟预算 |
  | :--- | ---: | ---: |
  | **代码补全（Code completion）** | 100 ms | 25 ms |
  | **交互式对话（Interactive chat）** | 500 ms | 50 ms |
  | **编程智能体（Coding agent）** | 2,000 ms | 80 ms |
  | **文本摘要（Summarization）** | 10,000 ms | 200 ms |

  不同业务的延迟容忍度横跨 **100 倍**（TTFT 从 100 ms 到 10,000 ms），意味着在满足 SLO 的前提下可采用差异化的降频节能空间。
- **右图：差异化的流量波峰波谷（Different Traffic — Azure LLM trace: request rate over 24 h）**
  - 展示 Azure 真实 LLM 生产环境 24 小时内的每秒请求速率（Requests / second）变化：
  - 凌晨 0:00 至 4:00 处于**低流量谷底（low traffic，约 10–15 req/s）**；
  - 午后 12:00 至 14:00 攀升至**高流量峰值（high traffic，超 110 req/s）**，随后在夜间回落。
- **核心结论（Takeaway）**：**在省电的同时守住服务等级目标（SLO），系统电源管理必须具备对用户态语义的可见性（Preserving SLOs requires visibility to the userspace）。**
- *来源：V. Kypriotis et al., PowerWeave.*

### Slide 36 · 专用硬件案例：初代 iPhone 触控屏 DSP 控制器

![Slide 36：美国专利申请 2006/0097991 中的 iPhone 多点触控 DSP 处理流水线与图像演进](/assets/slides/20_heterogeneity/slide-36.jpg)

回到消费电子中的经典硬件专用化案例——**初代 iPhone 的触控屏控制器**：

- **设计理念**：配备一颗**独立的数字信号处理器**（DSP）来专门解析电容式触控传感器的原始模拟/采样信号，从而**不给主 CPU 增加负担**（do not burden main CPU）。
- **左侧处理流程图（FIG. 16）**：
  1. `302` **接收原始数据（RECEIVE RAW DATA）**
  2. `304` **过滤原始数据（FILTER RAW DATA）**
  3. `306` **生成梯度数据（GENERATE GRADIENT DATA）**
  4. `308` **计算触控区域边界（CALCULATE BOUNDARIES FOR TOUCH REGIONS）**
  5. `310` **计算每个触控区域的坐标（CALCULATE COORDINATES FOR EACH TOUCH REGION）**
  6. `312` **执行多点追踪（PERFORM MULTIPOINT TRACKING）**
- **右侧信号演进示意图（FIG. 17A–17E）**：依次直观展示了含噪原始电容矩阵图（17A）→ 滤波去噪后的触控斑块（17B）→ 边缘梯度图（17C）→ 提取出的独立触控区域（17D）→ 最终输出给操作系统的各触点面积与精确 $(x, y)$ 坐标参数（17E）。
- *资料来源：美国专利申请 US Patent Application 2006/0097991*

### Slide 37 · 现代计算中能效比以往更重要：乔布斯《Thoughts on Flash》

![Slide 37：史蒂夫·乔布斯 2010 年公开信《Thoughts on Flash》关于硬件解码与续航的原文节选](/assets/slides/20_heterogeneity/slide-37.jpg)

**现代计算的现实**：能效往往比过去**更加**重要，而不是更不重要（Modern computing: efficiency often matters more than in the past, not less）。本页完整引用了 **史蒂夫·乔布斯 2010 年公开信《Thoughts on Flash》** 中关于电池续航与专用硬件视频解码的经典论述：

> “第四，是电池续航问题。
>
> 为了在播放视频时获得长续航，移动设备必须在**硬件**中解码视频；用软件解码会消耗过多电力。现代移动设备中使用的许多芯片都内置了一种名为 **H.264** 的硬件解码器——这是每一台蓝光 DVD 播放器都在使用的行业标准，并已被 Apple、Google（YouTube）、Vimeo、Netflix 及众多其他公司所采纳。
>
> 尽管 Flash 近期新增了对 H.264 的支持，但几乎所有 Flash 网站上的视频目前仍需要老一代解码器，而这些解码器并未在移动芯片中以硬件实现，只能在软件中运行。由此带来的差距令人震惊：例如在 iPhone 上，**H.264 硬件解码视频可以播放长达 10 小时，而用软件解码的视频不到 5 小时就会将电量彻底耗尽**。
>
> 当网站使用 H.264 重新编码视频后，他们完全不需要借助 Flash 就能提供视频播放。这些视频无需任何插件即可在 Apple Safari 和 Google Chrome 等浏览器中完美播放，并且在 iPhone、iPod 和 iPad 上呈现出极佳的效果。”

- *出处：Steve Jobs' “Thoughts on Flash”, 2010（`http://www.apple.com/hotnews/thoughts-on-flash/`）*

### Slide 38 · 专用图像处理管线案例：Nikon D7000 RAW 处理

![Slide 38：Nikon D7000 相机专用 ISP 与四核 MacBook Pro 运行 Lightroom 的 RAW 处理速度对比](/assets/slides/20_heterogeneity/slide-38.jpg)

**示例：我的\* Nikon D7000 数码单反相机上的图像处理**（*注脚：指课程创始人 Kayvon 的相机；讲师 Brian 使用的是 Canon T6i*）：

- **测试任务**：将来自图像传感器的 **1600 万像素（16 MPixel）RAW 原始数据**经去马赛克、降噪、白平衡与压缩管线处理为 JPG 图像：
  - **在相机机身内置专用 ISP 硬件上**：每张仅需约 **1/6 秒**（连拍速率达每秒 6 张，且仅由一块小相机电池供电）；
  - **在四核 MacBook Pro 笔记本上运行 Adobe Lightroom（通用 CPU 软件处理）**：每张需要 **1–2 秒**（速度慢了一个数量级，功耗却高得多）。
- **延伸说明**：这还只是一台较老的相机；在现代智能手机（如高速连拍模式 burst mode）中，依托更先进的专用图像信号处理器（ISP），图像处理性能已经快得令人难以置信。

## 五、效率与可编程性的权衡光谱（Slides 39–45）

### Slide 39 · 在能效与可编程性之间权衡

![Slide 39：能效提升与可编程性之间的权衡过渡页](/assets/slides/20_heterogeneity/slide-39.jpg)

**在效率与可编程性之间进行权衡（Trading Efficiency and Programmability）**：

- 更高的能源效率往往伴随着显著的代价（Improved energy efficiency often comes at a cost）：
  - 例如，对比在通用 CPU 上调试程序与在 GPU 上调试程序的难度差异；
- 接下来我们将沿着“通用可编程 → 固定专用”的光谱，考察更多硬件体系结构案例。

### Slide 40 · GPU 本身即异构多核处理器

![Slide 40：GPU 内部可编程 SIMD 核心阵列与图形专用固定功能单元的异构架构图](/assets/slides/20_heterogeneity/slide-40.jpg)

即便单独审视一颗 **GPU**，其内部本身也是一颗高度典型的**异构多核处理器**：

- **左侧区域：你在作业 2（Assignment 2）的 CUDA 程序中所使用的可编程计算资源**
  - 由 4 × 4 阵列排布的 **16 个可编程核心**构成，每个核心包含橙色的 **SIMD 执行单元（SIMD Exec）** 与本地 **缓存（Cache）**，面向高度数据并行的通用着色器与 CUDA 核函数计算。
- **右侧区域：图形专用的固定功能计算资源（Graphics-specific, fixed-function compute resources）**
  - **纹理单元（Texture，蓝色，4 组）**：专用纹理寻址、坐标变换与滤波硬件；
  - **曲面细分单元（Tessellate，浅绿色，4 组）**：将粗糙几何网格细分为高精细度几何曲面；
  - **裁剪/剔除与光栅化单元（Clip/Cull & Rasterize，浅蓝色，4 组）**：执行视锥裁剪、背面剔除与三角形像素覆盖判定；
  - **深度缓冲与混合单元（Zbuffer / Blend，绿色，6 组）**：执行深度测试与像素 Alpha 颜色混合；
  - **底部：调度器与工作分发器（Scheduler / Work Distributor）**。
- **最右侧**：整颗 GPU 芯片外部连接高带宽 **GPU 显存（GPU Memory）**。

### Slide 41 · GPU 固定功能硬件执行的典型图形任务

![Slide 41：光栅化、纹理映射与几何曲面细分三项 GPU 固定功能任务图示](/assets/slides/20_heterogeneity/slide-41.jpg)

本页直观展示了 GPU 中最适合交由固定功能硬件执行的三大典型图形学任务：

- **光栅化（Rasterization，左上图）**：
  - 定义：判定一个三角形（顶点为 $P_0, P_1, P_2$）在屏幕像素采样网格中覆盖了哪些像素点（图中三角形内部被命中的采样中心标记为红点，外部为黑点）。
- **纹理映射（Texture mapping，右上图）**：
  - 定义：对二维图像（如棋盘格纹理）进行透视扭曲与抗锯齿滤波，从而将丰富的表面细节贴合到三维几何表面上。
- **几何曲面细分（Geometric tessellation，底部图）**：
  - 定义：依据细分因子（图中矩形四条边分别标注细分度 2、3、5、7），由粗糙的原始多边形控制网格实时动态生成精细的内部三角形网格。

### Slide 42 · 现场可编程门阵列（FPGA）：ASIC 与处理器的折中方案

![Slide 42：FPGA 逻辑块与布线互连阵列、LUT 与触发器内部电路图及 Altera Cyclone IV 实物](/assets/slides/20_heterogeneity/slide-42.jpg)

**FPGA（Field Programmable Gate Arrays，现场可编程门阵列）** 处于定制 ASIC 与通用处理器之间的中间地带：

- **核心定位**：ASIC 与通用处理器之间的折中方案（Middle ground between an ASIC and a processor）。
- **硬件结构**：FPGA 芯片提供由**可编程互连布线网络**（Routing Fabric）连接起来的**逻辑块**（Logic Block）二维阵列，芯片外围排布 **I/O 块**（I/O Block，见图 a）。
- **编程方式**：程序员定义的数字电路逻辑直接由 FPGA 硬件门电路映射实现（右上配图为 Altera Cyclone IV FPGA 芯片实物）。
- **图 (b) 单个逻辑单元内部微结构**：
  - **可编程查找表（Programmable Look-Up Table, LUT）**：接收输入 $x_1, x_2, x_3, x_4$ 及进位输入 $C_{\text{in}}$（输出 $C_{\text{out}}$），通过配置 SRAM 真值表即可实现任意组合逻辑函数；
  - **触发器（Flip flop, FF，即 1 位寄存器）**：在时钟控制下锁存 LUT 输出，支持构建时序逻辑状态机；
  - **多路选择器（MUX）**：选择直接输出组合逻辑结果或经触发器寄存后的时序输出 $y$。
- *图片来源：Image credit: Bai et al. 2014*

### Slide 43 · 数据中心 FPGA 加速实践：Microsoft Project Catapult

![Slide 43：微软研究院 Project Catapult 1U 服务器与 PCIe FPGA 加速卡实物结构](/assets/slides/20_heterogeneity/slide-43.jpg)

**Project Catapult** [Putnam et al., ISCA 2014] 是工业界在超大规模数据中心部署 FPGA 异构加速的里程碑工程：

- **研究背景**：微软研究院（Microsoft Research）开展的利用 FPGA 加速数据中心核心工作负载的深度探索。
- **早期验证**：成功展示了将 **Bing 搜索引擎**的部分文档排序（document ranking）逻辑卸载至 FPGA 上运行，显著降低延迟并提升吞吐。
- **后续演进**：如今已在微软云服务的各类业务中被广泛用于加速深度神经网络（DNN）推理。
- **底部 1U 服务器硬件剖析**：
  - **整机架构**：双路 CPU 服务器 + 通过 PCIe 总线连接的定制 **FPGA 加速板**（图中右上为 FPGA 加速板特写，红框标出其在 1U 机箱右下角 CPU-1 后方的安装位置）。
  - **节点规格标注**：
    - 两颗 8 核 2.1 GHz Intel Xeon CPU（CPU-0 与 CPU-1）；
    - 64 GB DRAM 内存；
    - 4 块 2 TB 机械硬盘（HDD）+ 2 块 512 GB 固态硬盘（SSD）；
    - 万兆以太网（10 Gb Ethernet）；
    - 无需向服务器额外引出外部线缆（No cable attachments to server）；
  - **散热气流标注**：机箱内风道由左向右贯穿，风速 200 LFM，进风口温度达 $68\,^\circ\text{C}$ Inlet，对 FPGA 卡的功耗与散热提出了严苛约束。

### Slide 44 · 极致专用超级计算机：DE Shaw Research Anton

![Slide 44：DE Shaw Research 专用分子动力学超算 Anton 芯片实物与粒子相互作用 ASIC 管线图](/assets/slides/20_heterogeneity/slide-44.jpg)

在光谱的极致专用一端，是由 **DE Shaw Research** 研发的 **Anton 超级计算机**：

- **专攻领域**：高度专用于**分子动力学**（molecular dynamics）模拟的超级计算机，用于追踪蛋白质分子的长时间尺度动态演化。
- **异构专用架构**：
  - **粒子间相互作用定制 ASIC**：全机包含 **512 颗**专门用于计算原子/粒子间成对作用力的定制 ASIC 芯片（左下配图为印有 `DE Shaw Research ANTON` 字样的专用芯片封装实物）；
  - **吞吐导向子系统**：用于高效执行远程静电力计算所需的快速傅里叶变换（FFT）；
  - **定制低延迟通信网络**：专门针对 N-body（多体）模拟特有的空间通信模式量身打造。
- **右下粒子作用力计算流水线框图解析**：
  - 顶部输入 **Tower 粒子流**与 **Plate 粒子流**，分别存入 `Plate Particle Position and Parameter FIFO` 与 `Tower Particle Position and Parameter RAM`，并送入 `Plate and Tower Particle Match Units` 与 `Pair Queue and Select` 筛选有效粒子对；
  - 中游并行执行**粒子距离计算**（Particle Distance Calculations，输出 $r^2$）与**混合规则计算**（Combining Rule Calculations，输出 $1/\sigma^2$ 与 $\varepsilon$）；
  - 随后进入两条硬件评估流水线：**静电力函数求值器**（Electrostatic Function Evaluator，结合电荷 $q_p, q_t$）与**范德华力函数求值器**（Van der Waals Function Evaluator）；
  - 下游经加法器（Adder）与乘法器（Multiplier）计算三维力矢量 `Force(x,y,z)`、势能 `Potentials` 与能量 `Energy`，最终汇总至 **Tower 与 Plate 受力归约单元**（Tower and Plate Force Reduction）输出 `Tower Forces` 与 `Plate Forces`。

### Slide 45 · 小结：为任务选择合适的计算工具（Pat Hanrahan 分类谱系）

![Slide 45：从能效优化 CPU 到定制 ASIC 的效率与可编程性权衡光谱图](/assets/slides/20_heterogeneity/slide-45.jpg)

本页以一条双向光谱轴全面总结了五大类计算平台的能效与可编程性权衡（致谢斯坦福大学 Pat Hanrahan 教授提出该分类法）：

| 光谱位置（从左至右） | 硬件类别 | 典型代表 / 应用领域 | 相对能效提升 | 可编程性与工程成本 |
| :---: | :--- | :--- | :--- | :--- |
| 1 | **能效优化 CPU**（Energy-optimized CPU） | ARM 处理器 | 基准（1×） | **最易于编程**（Easiest to program） |
| 2 | **吞吐导向处理器**（Throughput-oriented processor, GPU） | NVIDIA Tegra / 现代 GPU | **约 10 倍能效提升**（~10× more efficient） | 需显式暴露大规模数据并行 |
| 3 | **可编程数字信号处理器**（Programmable DSP） | Qualcomm Hexagon DSP | 介于 GPU 与 FPGA 之间 | 面向特定信号/媒体指令集编程 |
| 4 | **FPGA / 未来可重构逻辑**（FPGA / Future reconfigurable logic） | Xilinx Virtex-5 等 | **约 100 倍？（尚无定论，jury still out）** | **难以编程**（如何降低编程门槛仍是活跃研究前沿） |
| 5 | **专用集成电路**（ASIC） | 视频编解码、音频播放、相机 RAW 处理、神经网络（未来趋势？） | **约 100–1000 倍能效提升**（~100–1000× more efficient） | **不可编程** + 设计、验证与流片成本高达 **数千万至数亿美元**（10–100's millions of dollars） |

- *致谢：Credit Pat Hanrahan for this taxonomy*

## 六、异构体系结构的设计挑战与陷阱（Slides 46–49）

### Slide 46 · 异构设计的挑战（章节过渡）

![Slide 46：章节过渡页——异构设计的挑战](/assets/slides/20_heterogeneity/slide-46.jpg)

- **章节标题**：异构设计的挑战（Challenges of heterogeneous designs）

### Slide 47 · 硬件设计者的异构资源配比难题

![Slide 47：同构系统与异构系统在芯片设计阶段面临的资源配比抉择](/assets/slides/20_heterogeneity/slide-47.jpg)

- **本课程迄今为止的假设（同构系统，Homogeneous system）**：
  - 芯片上的每一个处理器都可以用来执行任何任务；
  - 为了获得相对于串行执行的最佳加速比，核心原则是“让所有处理器时刻保持忙碌（keep all processors busy all the time）”。
- **异构系统（Heterogeneous system）**：为每项任务匹配最偏好的专用处理器。
  - **硬件系统设计者面临的严峻挑战**：究竟什么样的资源配比才能同时满足性能、成本与能耗目标？
  - 如果**吞吐导向资源过少**：并行工作负载的峰值性能与能效受限（事后看来本该把更多芯片资源分配给吞吐核）；
  - 如果**串行处理资源过少**：系统将惨遭 **Amdahl 定律**反噬（get bitten by Amdahl's Law）；
  - **应该划拨多少芯片面积给视频编解码等特定固定功能单元？**（划给专用功能的每一平方毫米硅片，都是在削减通用处理资源！）
- **深远影响**：芯片设计阶段面临前所未有的压力——必须在流片之前就极其精准地预测和理解未来几年的目标工作负载特征（increased pressure to understand workloads accurately at chip design time）。

### Slide 48 · 异构设计的典型陷阱：固定功能单元供给不足导致全片低效

![Slide 48：Molnar 2010 光栅化单元供给不足引发全芯片 99% 可编程单元效率暴跌示例](/assets/slides/20_heterogeneity/slide-48.jpg)

本页引用 **Steve Molnar（2010）** 的经典量化算例，配以 GPU 架构图与三角形光栅化箭头示意，揭示异构设计中极易踩中的“木桶短板陷阱”：

- **设定场景**：假设某图形工作负载中 **10%** 的计算任务是**光栅化（rasterization）**。
- **供给不足失误（Under-provisioning）**：
  - 芯片架构师选择只为 GPU 上的固定功能光栅化单元分配 **1% 的芯片面积**；
  - 但实际工作负载要求该单元多提供 **20% 的吞吐量**，也就是说原本需要 **1.2% 的芯片面积**。
- **灾难性后果**：
  - 光栅化单元立刻成为整条流水线的绝对瓶颈；
  - 芯片上极为昂贵的通用可编程处理器阵列（占整颗芯片 **99% 的面积**）不得不频繁空转，等待光栅化单元喂入数据；
  - 最终导致**芯片其余 99% 的庞大面积只能以 80% 的效率运行**（为省下 0.2% 的芯片面积，白白浪费了近 20% 的整片算力）！
- **工程现实反作用**：由于供给不足的惩罚极其惨重，架构师往往被迫趋于保守，刻意**过度配置**（over-provision）各个固定功能模块——然而这又会反过来侵蚀固定功能硬件原本的面积与成本优势。
- *文献来源：[Molnar 2010]*

### Slide 49 · 硬件与软件双重视角下的异构挑战

![Slide 49：异构系统给硬件设计者与软件开发者带来的双重挑战全景](/assets/slides/20_heterogeneity/slide-49.jpg)

全面审视异构系统（为每项任务匹配首选处理器）带来的硬软件双重挑战：

- **硬件设计者面临的挑战**：如何确定最优的资源组合配比？
  - 吞吐导向资源过少 → 并行负载的峰值吞吐量偏低；
  - 串行处理资源过少 → 受限于工作负载中的串行部分；
  - 为视频等特定功能划拨多少芯片面积？这些硅片资源均直接取自通用处理器的预算；
  - **工作负载比例必须在芯片设计时提前预判**；
  - 一旦流片成型，**硬件系统无法适应随时间推移而变化的应用习惯或全新算法**。
- **软件开发者面临的挑战**：如何将程序高效地映射到一组异构硬件资源集合上？
  - 核心难题仍是“为任务挑对工具”：必须设计能够良好拆分的算法，使各个子模块分别精准契合机器上不同的处理单元；
  - 异构系统上的**任务调度问题远比同构系统复杂**；
  - 目标机器上实际可用的异构资源配比，甚至会反过来**决定软件算法的选择**；
  - **软件可移植性噩梦（Software portability nightmare）**——跨不同代际、不同厂商的异构芯片维护高性能代码极其困难（我们将在下一讲深入探讨这一问题）。

## 七、降低能耗的第二大支柱：减少数据搬运与总结（Slides 50–53）

### Slide 50 · 降低能耗的两大核心思想

![Slide 50：降低计算能耗的两大支柱——专用化处理与减少数据搬运](/assets/slides/20_heterogeneity/slide-50.jpg)

本页以极简的过渡页点明节能体系结构设计的两大核心思想：

- **降低能耗的核心思想 1**：**采用专用化处理（use specialized processing）**
- **降低能耗的核心思想 2**：**减少数据搬运（move less data）**

### Slide 51 · 数据搬运的高昂能耗代价与局部性原则

![Slide 51：算术运算与片上 SRAM、片外移动 DRAM 访存的皮焦耳级能耗对比](/assets/slides/20_heterogeneity/slide-51.jpg)

**移动系统设计的黄金经验法则**：始终竭尽全力减少从主存传输的数据量（always seek to reduce amount of data transferred from memory）：

- 课程前期我们强调减少通信是为了避免处理器停顿（提升性能）；而现在，我们减少通信更是为了**大幅削减能源消耗**。
- **能耗量级估算（“Ballpark” numbers，来源：Bill Dally [NVIDIA]、Tom Olson [ARM]）**：

  | 操作类型 | 单次操作大致能耗 | 与整数运算量级对比 |
  | :--- | ---: | ---: |
  | 整数运算（Integer op）* | ~ **1 pJ** | 1× |
  | 浮点运算（Floating point op）* | ~ **20 pJ** | 20× |
  | 从片上 1 mm 外的本地小 SRAM 读取 64 位数据 | ~ **26 pJ** | 26× |
  | 从低功耗移动主存（LPDDR DRAM）读取 64 位数据 | ~ **1,200 pJ** | **1,200×** |

  - **右侧红色箭头关键启示**：从 LPDDR 读一次 64 位数据的能耗高达 1,200 pJ，相当于 **60 次浮点运算** 或 **1,200 次整数运算**！这表明：**在针对能效优化代码时，宁愿现场重新计算某个中间值，也比将其写回主存再重新读取划算得多**（recomputing values, rather than storing and reloading them, is a better answer when optimizing code for energy efficiency!）。
- **系统级推论（Implications）**：
  - 以 **10 GB/s** 的速率从主存读取数据，仅访存一项就消耗约 **1.6 瓦**（1.6 watts）功率；
  - 然而一整颗移动 GPU 的总功耗预算才仅仅约 **1 瓦（~1 watt）**（别忘了手机同时还要驱动 CPU、屏幕显示、无线射频模块等）；
  - 参照电池容量：iPhone 6 电池约 **7 瓦时**（对比 15 英寸 MacBook Pro 笔记本为 **99 瓦时**）；
  - 结论：**充分挖掘数据局部性至关重要（Exploiting locality matters!!!）**。
- *注脚（\*）：此处 1 pJ / 20 pJ 仅计入执行逻辑/算术运算单元本身的能耗，尚未包含指令译码、从寄存器堆读取操作数等周边控制开销。*

### Slide 52 · 能效优化计算的三大演进趋势

![Slide 52：能效优化计算的三大趋势——少算、专用计算单元、降低带宽需求](/assets/slides/20_heterogeneity/slide-52.jpg)

纵观现代计算机体系结构，**能效优化计算**（energy-optimized computing）呈现三大核心演进趋势：

1. **减少计算量（Compute less!）**
   - 每一次计算都在消耗实打实的能量：如果某个并行算法虽然跑得更快，但所做的总计算工作量远超其串行版本（即工作不高效，work-inefficient），在能效优先的场景下它可能并不可取。
2. **计算单元专用化（Specialize compute units）**
   - **异构处理器**：类 CPU 核心（低延迟）+ 吞吐优化核心（类 GPU 核心）；
   - **固定功能单元**：音频处理、“运动传感器处理”、视频编解码，以及图像处理/计算机视觉等专用引擎；
   - **专用指令集扩展**：不断扩张的 AVX 向量指令集，以及专门加速 AES 加密的新指令（如 AES-NI）；
   - **可编程软逻辑**：FPGA。
3. **降低内存带宽需求（Reduce bandwidth requirements）**
   - **极致利用局部性**：重构算法与数据排布，尽可能在片上缓存/暂存器中复用数据；
   - **激进使用数据压缩**：主动付出额外的片上计算，在将数据写往或传输自片外主存之前进行压缩（由于计算远比访存省电，用算力换带宽非常划算；未来也将看到更多固定功能硬件专门用于降低通用数据压缩与解压缩的开销）。

### Slide 53 · 本讲总结

![Slide 53：本讲核心要点总结](/assets/slides/20_heterogeneity/slide-53.jpg)

- **异构并行处理（Heterogeneous parallel processing）**：使用多种计算资源的组合，使每种硬件分别精准匹配目标应用程序中的混合计算需求：
  - 包括延迟优化的串行核心、吞吐优化的并行核心，以及面向特定领域的固定功能处理器；
  - 这一范式已全面渗透到现代计算的各个层级：移动处理器、数据中心服务器与超级计算机。
- **系统设计哲学的根本转向**：传统“优秀系统设计”的经验法则是打造简单、通用的组件：
  - 这一传统法则已不再适用于以**每瓦特性能**（perf/watt）为首要优化目标的新兴处理系统；
  - 如今的系统目标是：构建一套既能满足性能指标、又能将能源消耗降至最低的异构组件集合。
- **挑战已向上转移至软件程序员**：
  - 当代计算机科学研究的核心挑战之一：**如何为层出不穷的新兴异构体系结构编写既高效又具备良好可移植性的并行程序？**
