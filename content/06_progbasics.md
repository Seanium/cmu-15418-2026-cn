本讲系统阐述并行程序设计的核心方法论：从回顾三大并行编程模型及现代混合实践出发，经由海洋洋流模拟与 Barnes-Hut 星系演化两个经典科学计算案例认识应用中的并行性与依赖结构，继而沿 **分解**（Decomposition）、**分配**（Assignment）、**编排**（Orchestration）与 **硬件映射**（Mapping）四步法框架展开，并结合 Amdahl 定律量化串行依赖对加速比的硬性限制；随后以完整的 **二维网格偏微分方程求解器**（2D Grid Solver）为主线，横跨数据并行、共享地址空间（SPMD）与消息传递三种编程模型，深入剖析红黑着色算法重构、互斥与局部规约优化、三屏障化单屏障技巧、点对点同步、幽灵单元（Ghost Cells）、同步收发死锁修复以及非阻塞异步通信机制。

> 本讲对应 CMU 15-418/15-618 Fall 2026 原始课件 `06_progbasics.pdf`（课件内页标注为 Lecture 7: Parallel Programming Basics，共 63 页）。下文按原始页面顺序（Slide 01–63）逐页给出完整中文对照翻译、公式推导、代码清单与图示解析。

---

## 1. 课程导言与并行编程模型回顾

### Slide 01 · 课程封面：并行编程基础

![Slide 01：课程封面：并行编程基础](/assets/slides/06_progbasics/slide-01.jpg)

- **课程标题**：Parallel Computer Architecture and Programming（并行计算机体系结构与编程）
- **课程编号与学期**：CMU 15-418/15-618, Fall 2026
- **讲次与主题**：**Lecture 7：并行编程基础**（Parallel Programming Basics）

---

### Slide 02 · 课程公告

![Slide 02：课程公告](/assets/slides/06_progbasics/slide-02.jpg)

- **作业 1**（Assignment 1）：今晚截止（可使用迟交天数 `+ late days`）。
- **作业 2**（Assignment 2）：今晚发布。
- **随堂小测**：本周五将进行关于 GPU / CUDA 的简短测验，时长约 5 分钟（`~ 5 min`）。
- **课程平台**：所有同学均已加入 Ed / Autolab / Gradescope。

---

### Slide 03 · 回顾：三大并行编程模型

![Slide 03：回顾：三大并行编程模型](/assets/slides/06_progbasics/slide-03.jpg)

本页系统回顾前序课程介绍的三种核心并行编程抽象模型：

1. **共享地址空间**（Shared address space）
   - 通信是非结构化的，隐式蕴含在普通的内存加载（loads）与存储（stores）操作之中。
   - 是一种符合直觉的自然编程方式，但也极易让程序员「搬起石头砸自己的脚」（shoot yourself in the foot）。
   - 程序可能在功能上完全正确，却因为隐式通信开销或同步问题而性能欠佳。
2. **消息传递**（Message passing）
   - 将所有线程/进程间的通信严格结构化为显式的消息收发。
   - 相较于共享地址空间模型，写出第一个正确运行的程序通常更具挑战性。
   - 但这种强制性的结构化约束，往往更有助于构建出第一个既正确又具备良好可扩展性（scalable）的程序。
3. **数据并行**（Data parallel）
   - 将计算组织为作用于整个数据集合之上的大规模 `map` 操作。
   - 假设存在一个共享地址空间用于加载输入并存储计算结果，但该模型严格限制 `map` 不同迭代之间的通信（核心目标是保持各迭代的独立处理能力）。
   - 现代数据并行实现通常鼓励、但不再强制限定这种严格无交互的结构。

---

### Slide 04 · 现代工程实践：混合编程模型

![Slide 04：现代工程实践：混合编程模型](/assets/slides/06_progbasics/slide-04.jpg)

在现代高性能计算与分布式系统的工程实践中，混合使用多种编程模型已成为主流：

- **节点内共享地址空间 + 节点间消息传递**：在集群的单个多核计算节点内部采用共享地址空间编程，而在不同计算节点之间采用消息传递编程。
  - 这种组合在工程实践中非常普遍。
  - 在共享地址空间能够高效实现的边界内（即单节点内部）充分利用其编程便利性，而在跨节点边界则强制要求显式通信。
- **类数据并行模型引入共享内存同步原语**：现代类数据并行（Data-parallel-ish）编程模型（如 CUDA、OpenCL）在核函数（kernels）内部支持共享内存风格的同步原语。
  - 从而允许受限形式的迭代间通信。

---

## 2. 典型并行科学计算应用案例

### Slide 05 · 章节过渡：待并行化应用示例

![Slide 05：待并行化应用示例](/assets/slides/06_progbasics/slide-05.jpg)

- 本节标题页：**待并行化的应用示例**（Examples of applications to parallelize）。接下来将通过海洋洋流模拟与星系演化两个经典科学计算应用，观察实际问题中的并行性与数据依赖结构。

---

### Slide 06 · 案例一：海洋洋流模拟

![Slide 06：海洋洋流模拟](/assets/slides/06_progbasics/slide-06.jpg)

- **空间离散化**：将三维海洋体积切分为若干水平切片，每一层切片表示为一个二维网格（2D grid）。
- **时间离散化**：以离散时间步长 $\Delta t$ 刻画海洋状态随时间的演化过程。
- **精度与计算量**：高精度模拟需要极小的时间步长 $\Delta t$ 以及高分辨率的空间网格。
- **图示解析**：左侧展示了堆叠的多层二维水平切片构成的三维海洋模型；右侧将其中一层切片放大，呈现为规则排列的二维网格点阵列（红黑交替着色的网格点，预示了后文将介绍的红黑网格迭代求解方式）。
- *图源注记：Culler, Singh, and Gupta*。

---

### Slide 07 · 海洋模拟中的依赖关系在哪里？

![Slide 07：海洋模拟中的依赖关系分析](/assets/slides/06_progbasics/slide-07.jpg)

- **副标题**：海洋模拟单个时间步中的依赖关系（Dependencies in one time step of ocean simulation）。
- **图示符号说明**：
  - 图中的每个**方框**（Boxes）对应作用于某个或某组二维网格上的计算操作。
  - 连接方框的**线条**（Lines）表达不同网格计算之间的数据依赖关系。
- **单时间步计算依赖图自上而下分解**：
  1. 顶层多条可并行的网格初始化与预处理分支：
     - 将 $\psi_1$ 的拉普拉斯算子存入 $W1_1$；将 $\psi_3$ 的拉普拉斯算子存入 $W1_3$；合并后对 $W1_1$ 和 $W1_3$ 的各列加上 $f$ 值；再计算 $(W_1, T_1)$ 与 $(W1_3, T_3)$ 的雅可比行列式存入 $W5_1, W5_3$。
     - 将 $\psi_1, \psi_3$ 复制到 $T_1, T_3$；将 $\psi_{1M}, \psi_{3M}$ 复制到 $\psi_1, \psi_3$；再将 $T_1, T_3$ 复制回 $\psi_{1M}, \psi_{3M}$。
     - 将 $\psi_1 - \psi_3$ 存入 $W2$，同时将计算出的 $\psi_2$ 值存入 $W3$；随后将 $(W2, W3)$ 的雅可比行列式存入 $W6$。
     - 初始化 $\gamma_a$ 与 $\gamma_b$；依次计算 $\psi_{1M}, \psi_{3M}$ 的拉普拉斯算子存入 $W7_{1,3}$、$W7_{1,3}$ 的拉普拉斯算子存入 $W4_{1,3}$、以及 $W4_{1,3}$ 的拉普拉斯算子存回 $W7_{1,3}$。
  2. 汇合更新 $\gamma$ 表达式（`Update the γ expressions`）。
  3. **红框高亮环节 1**：求解 $\psi_a$ 的方程并将结果存入 $\gamma_a$（`Solve the equation for ψ_a and put the result in γ_a`）。
  4. 计算 $\psi_a$ 的积分（`Compute the integral of ψ_a`）。
  5. 分支并行：左侧计算 $\psi = \psi_a + C(t)\psi_b$（注：$\psi_a$ 以及当前的 $\psi$ 维护在 $\gamma_a$ 矩阵中）；右侧为 **红框高亮环节 2**：求解 $\Phi$ 的方程并将结果存入 $\gamma_b$（`Solve the equation for Φ and put result in γ_b`）。
  6. 利用 $\psi$ 和 $\Phi$ 更新 $\psi_1$ 与 $\psi_3$。
  7. 更新流函数（streamfunction）累计和，并判定是否终止程序。
- **红色标注说明**：后文详细剖析的「网格求解器（grid solver）」示例，正对应图中被两个红框标出的核心方程求解阶段。
- **并行性总结**：该应用中既存在**单个网格内部的并行性**（数据并行），也存在**跨不同网格操作的任务级并行性**。为简化实现，实际程序通常仅利用数据并行性。
- *图源注记：Culler, Singh, and Gupta*。

---

### Slide 08 · 案例二：星系演化与 Barnes-Hut 算法

![Slide 08：星系演化与 Barnes-Hut 算法](/assets/slides/06_progbasics/slide-08.jpg)

- **副标题**：Barnes-Hut 算法（Barnes-Hut algorithm）。
- **物理建模与复杂度分析**：
  - 将整个星系表示为由 $N$ 个粒子组成的集合（可将每个粒子视为一颗恒星）。
  - 目标是计算每个粒子因万有引力所受到的合力：
    - **朴素算法复杂度为 $O(N^2)$**：由于万有引力具有无限作用范围，每个粒子都必须与其余所有粒子相互作用。
    - **远场近似优化**：万有引力大小随距离迅速衰减，因此算法通过将遥远星团近似为单个质点来换取显著的性能提升。
    - **最终结果**：得到一种时间复杂度为 $O(N \lg N)$ 的高效算法，用于计算所有恒星之间的引力。
- **图示解析**：
  - 黑色实心点标注为「正在计算受力的目标恒星」（Star on which forces are being computed）。
  - 其紧邻左侧的空心圆标注为「距离过近而无法近似的恒星」（Star too close to approximate），必须直接逐对精确计算引力。
  - 下方小方框内含 4 颗恒星，标注为「距离足够远、可近似至质心的较小星团（视作单一质量体）」（Small group far enough away to approximate to center of mass / treat as single mass）。
  - 右上方大方框内含大量恒星，标注为「距离足够远、可整体近似的大型星团（视作单一质量体）」（Large group far enough away to approximate / treat as single mass）。

---

### Slide 09 · Barnes-Hut 四叉树结构与遍历

![Slide 09：Barnes-Hut 四叉树空间划分与数据结构](/assets/slides/06_progbasics/slide-09.jpg)

- **图示解析**：
  - **左图（空间域，Spatial Domain）**：将二维空间递归地四等分为更小的正方形区域，粒子密集处划分更深，稀疏处划分更浅。图中用绿色方框标出一个边长为 $L$ 的子区域，该区域内部包含若干聚集粒子；一条红色虚线连接绿色子区域的中心与右侧的红色目标恒星，其长度记为距离 $D$。
  - **右图（天体的四叉树表示，Quad-Tree Representation of Bodies）**：与左侧空间划分一一对应。白色空心圆代表内部节点，黑色实心圆代表叶节点（单个恒星），红色实心圆对应目标恒星，绿色高亮空心圆对应左侧绿色方框所代表的内部节点。
- **数据结构与引力计算规则**：
  - **叶节点**（Leaf nodes）：表示单个恒星粒子。
  - **内部节点**（Interior nodes）：存储其子树中所有天体的**质心位置**（center of mass）以及**聚合总质量**（aggregate mass）。
  - **树遍历计算合力**：为计算每个天体所受的合力，从根节点起遍历四叉树并不断累加其余天体施加的引力：
    - 若满足远场判据 $\frac{L}{D} < \theta$，则直接使用该内部节点的聚合总质量与质心计算近似引力；否则继续向下递归访问其子节点。
  - **预期访问节点数**：单个天体在遍历中预期触及的节点数量级约为：

$$\text{Expected nodes touched} \sim \frac{\lg N}{\theta^2}$$

---

## 3. 创建并行程序的方法论：四步法与 Amdahl 定律

### Slide 10 · 创建并行程序的思维过程与加速比

![Slide 10：创建并行程序的思维过程与加速比定义](/assets/slides/06_progbasics/slide-10.jpg)

- **思维过程**（Thought process）：
  1. **识别可并行执行的工作**（Identify work that can be performed in parallel）；
  2. **划分工作，并同步划分与工作相关联的数据**（Partition work, and also data associated with the work）；
  3. **管理数据访问、通信与同步**（Manage data access, communication, and synchronization）。
- **核心优化目标之一：加速比**（Speedup）\*
  - 对于固定规模的计算问题，使用 $P$ 个处理器时的加速比定义为：

$$\text{Speedup}(P\text{ processors}) = \frac{\text{Time}(1\text{ processor})}{\text{Time}(P\text{ processors})}$$

- **脚注 \***：并行化的其他目标还包括实现更高的资源效率（成本、芯片面积、功耗等），或者求解规模超出单台机器内存容量的更大问题。

---

### Slide 11 · 并行程序构建四步法全景图

![Slide 11：并行程序构建四步法全景图](/assets/slides/06_progbasics/slide-11.jpg)

本页引用 Culler、Singh 与 Gupta 的经典并行编程架构图，展示从待解问题到物理硬件执行的四个核心阶段：

1. **待解问题**（Problem to solve）
   - 经由 **分解**（Decomposition）$\longrightarrow$ 拆分为多个不同粒度的 **子问题**（Subproblems，亦称「任务 tasks」或「待做工作 work to do」，图中以宽度各异的圆角矩形表示）。
2. **子问题 / 任务**
   - 经由 **分配**（Assignment）$\longrightarrow$ 指派给一组 **并行线程**（Parallel Threads∗∗，亦称「工作者 workers」，图中以 8 个虚线方框表示）。
3. **并行线程 / 工作者**
   - 经由 **编排**（Orchestration）$\longrightarrow$ 组织为包含显式或隐式交互的 **并行程序**（Parallel program，即相互通信的线程集合，图中在 8 个虚线方框之间添加了错综复杂的有向通信箭头）。
4. **并行程序**
   - 经由 **映射**（Mapping）$\longrightarrow$ 落脚到 **并行机器上的物理执行**（Execution on parallel machine，图中以 4 个多核处理器核心结构示意图表示）。

- **右下角核心提示**：上述四个阶段的职责既可以由**程序员**承担，也可以由**系统**（编译器、运行时系统、硬件）承担，或者由二者共同分担！
- **脚注 ∗∗**：此处选用「线程（Threads）」作为通用术语（I had to pick a term）。
- *图源注记：改编自 Culler, Singh, and Gupta*。

---

### Slide 12 · 阶段一：分解（Decomposition）

![Slide 12：分解阶段的核心概念](/assets/slides/06_progbasics/slide-12.jpg)

- **定义**：将原始问题拆解为能够并行执行的若干任务（tasks）。
  - 分解不必在运行前静态完成。
  - 在程序执行过程中，可以动态识别并产生新的任务。
- **核心思想**：至少创建足够数量的任务，以使目标机器上的所有执行单元都保持繁忙。
- **分解阶段的关键所在**：**识别依赖关系**（或者说，识别依赖关系的缺失）。

---

### Slide 13 · Amdahl 定律：依赖限制最大并行加速比

![Slide 13：Amdahl 定律：依赖限制最大加速比](/assets/slides/06_progbasics/slide-13.jpg)

- 设想你正在运行自己最常用的串行程序……
- 令 $S$ 表示该串行程序执行时间中**本质上必须串行**（inherently sequential）的部分所占的比例（即由于数据依赖而无法并行执行的部分）。
- 那么，通过并行执行所能获得的最大加速比必然满足：

$$\text{Maximum Speedup} \le \frac{1}{S}$$

---

### Slide 14 · 简单案例：二维图像两步计算的串行基准

![Slide 14：二维图像两步计算的串行基准](/assets/slides/06_progbasics/slide-14.jpg)

- **问题设定**：考虑对一幅 $N \times N$ 的像素图像（右侧示意图）执行两步计算：
  - **步骤 1**（Step 1）：将所有像素的亮度翻倍（每个网格元素上的计算彼此完全独立）。
  - **步骤 2**（Step 2）：计算所有像素值的平均值。
- **程序的串行实现**：
  - 两个步骤均需约 $N^2$ 的时间，因此总执行时间约为 $2N^2$。
- **执行剖面图解析**（左下角）：横轴为执行时间（Execution time），纵轴为并行度（Parallelism）。在串行实现中，并行度恒为 $1$：紫色矩形代表步骤 1（宽 $N^2$、高 $1$），紧接其后的绿色矩形代表步骤 2（宽 $N^2$、高 $1$）。

---

### Slide 15 · 第一次并行尝试（使用 $P$ 个处理器）

![Slide 15：第一次并行尝试（仅并行化步骤 1）](/assets/slides/06_progbasics/slide-15.jpg)

- **并行策略**：
  - **步骤 1**：**并行执行**，阶段 1 耗时为 $N^2 / P$。
  - **步骤 2**：**串行执行**，阶段 2 耗时为 $N^2$。
- **整体性能分析**：

$$\text{Speedup} \le \frac{2n^2}{\dfrac{n^2}{p} + n^2}$$

$$\text{Speedup} \le 2$$

- **执行剖面图对比**（右侧上下两图）：
  - **上图（串行程序）**：步骤 1（紫，宽 $N^2$、高 $1$）与步骤 2（绿，宽 $N^2$、高 $1$）顺次执行。
  - **下图（并行程序）**：步骤 1（紫）被压缩为宽 $N^2 / P$、高 $P$ 的窄高矩形，但步骤 2（绿）仍维持宽 $N^2$、高 $1$ 的长条。由于步骤 2 占据了原始工作量的一半，无论投入多少处理器 $P$，总加速比永远不可能超过 $2\times$。

---

### Slide 16 · 改进方案：并行化步骤 2

![Slide 16：并行化步骤 2（局部和规约）](/assets/slides/06_progbasics/slide-16.jpg)

- **改进策略**：
  - **步骤 1**：并行执行，阶段 1 耗时为 $N^2 / P$。
  - **步骤 2**：先**并行计算局部和**（partial sums），再**串行合并最终结果**，阶段 2 耗时为 $N^2 / P + P$。
- **整体性能分析**：

$$\text{Speedup} \le \frac{2n^2}{\dfrac{2n^2}{p} + p}$$

- **关键结论**（Note）：当问题规模远大于处理器数量（$N \gg P$）时，$\text{speedup} \to P$。
- **执行剖面图解析**（右下角）：
  - 紫色矩形（步骤 1）与绿色矩形（步骤 2 的并行局部求和）均以满并行度 $P$ 运行，宽度各为 $N^2 / P$。
  - 末尾紧跟一个被红圈标出的窄矮黄色矩形，高度为 $1$、宽度为 $P$，标注为「**额外开销：合并局部和**」（overhead: combining the partial sums）。

---

### Slide 17 · Amdahl 定律的一般形式与加速比曲线

![Slide 17：Amdahl 定律一般公式与加速比曲线](/assets/slides/06_progbasics/slide-17.jpg)

- **定义**：令 $S$ 表示总工作量中本质上必须串行执行的比例。
- **通用公式**：在 $P$ 个处理器上可达到的最大加速比由下式给出：

$$\text{speedup} \le \frac{1}{s + \dfrac{1 - s}{p}}$$

- **曲线图解析**：横轴为处理器数量（Processors，刻度 $0$ 至 $64$），纵轴为最大加速比（Max Speedup，刻度 $0$ 至 $40$），绘制了三条不同串行比例 $S$ 对应的理论加速比上限曲线：
  - **$S = 0.01$**（$1\%$ 串行）：在 $64$ 个处理器上接近 $39\times$（极限渐近值为 $100\times$），加速比随核数增长仍保持明显上升。
  - **$S = 0.05$**（$5\%$ 串行）：在 $64$ 个处理器上仅约 $15.4\times$（极限渐近值为 $20\times$），增长明显趋缓。
  - **$S = 0.1$**（$10\%$ 串行）：在 $64$ 个处理器上已基本饱和于约 $8.8\times$（极限渐近值仅为 $10\times$），继续增加处理器几乎不再带来收益。

---

### Slide 18 · 分解：谁来负责执行分解？

![Slide 18：分解职责归属与自动并行化编译器的挑战](/assets/slides/06_progbasics/slide-18.jpg)

- **谁负责执行分解？**
  - 在绝大多数情况下：由**程序员**负责。
- **自动并行化面临的困境**：对串行程序进行自动分解至今仍是一个极具挑战性的研究课题（在通用场景下极为困难）：
  - 编译器必须能够精确分析整个程序并识别出所有依赖关系。
  - 若依赖关系取决于运行时输入数据（data dependent，在编译期不可知），编译器将难以静态判定。
  - 研究人员目前仅在简单规则循环嵌套（simple loop nests）上取得了一定程度的成功。
  - 面向复杂通用代码的「魔法自动并行化编译器」（magic parallelizing compiler）至今仍未实现。

---

### Slide 19 · 阶段二：分配（Assignment）位置示意

![Slide 19：四步法中的分配阶段](/assets/slides/06_progbasics/slide-19.jpg)

- 本页在并行程序构建四步法全景图中用红圈高亮标出第二阶段——**分配**（Assignment），即从「子问题 / 任务」过渡到「并行线程 / 工作者（workers）」的桥梁。
- *脚注 ∗∗：沿用前文约定，以「线程（Threads）」作为工作者的统称*。

---

### Slide 20 · 分配阶段的定义、目标与职责分工

![Slide 20：分配阶段的定义与核心目标](/assets/slides/06_progbasics/slide-20.jpg)

- **核心定义**：将分解出的任务分配给具体的线程∗∗。
  - 将「任务（tasks）」理解为**待做的事情**（things to do）。
  - 将「线程（threads）」理解为**干活的工作者**（workers）。
- **核心目标**：**均衡工作负载**（balance workload），同时**降低通信开销**（reduce communication costs）。
- **执行时机**：既可以静态完成（statically），也可以在程序执行过程中动态完成（dynamically during execution）。
- **职责分工**：尽管分解阶段通常仍由程序员承担，但许多并行编程语言与运行时系统已经接管了「分配」阶段的职责。
- *脚注 ∗∗：这里仍暂用「线程」一词指代工作者，稍后会在具体示例中进一步阐明*。

---

### Slide 21 · ISPC 中的任务分配示例：手动静态 vs 系统托管

![Slide 21：ISPC 中的静态手动分配与 foreach 系统托管分配对比](/assets/slides/06_progbasics/slide-21.jpg)

本页左右并排对比了在 ISPC 中实现泰勒级数求解 `sinx` 的两种分配写法：

#### 左侧代码：程序员管理的静态交错分配

```c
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
            value += sign * numer / denom;
            numer *= x[idx] * x[idx];
            denom *= (2*j+2) * (2*j+3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

- **分解方式**：按循环迭代分解工作。
- **程序员管理的分配**（Programmer-managed assignment）：
  - **静态分配**（Static assignment）。
  - 以**交错**（interleaved）方式将循环迭代分配给各个 ISPC 程序实例（步长为 `programCount`，每个实例偏移量为 `programIndex`）。
- *校注：原课件左侧代码倒数第 3 行的 `result[i] = value;` 实为笔误，正确下标应为 `result[idx]`；此处按原课件逐字保留*。

#### 右侧代码：利用 `foreach` 由系统管理分配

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
            value += sign * numer / denom;
            numer *= x[i] * x[i];
            denom *= (2*j+2) * (2*j+3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

- **分解方式**：同样按循环迭代分解工作。
- **系统管理的分配**（System-manages assignment）：
  - 图中红框高亮的 `foreach` 语言结构直接向系统暴露了彼此独立的迭代工作。
  - 由系统负责管理迭代任务到 ISPC 程序实例的分配（该语言抽象为动态分配留出了空间，不过当前的 ISPC 实现仍采用静态分配）。

---

### Slide 22 · 使用 Pthreads 的静态分块分配示例

![Slide 22：使用 Pthreads 的静态分块分配示例](/assets/slides/06_progbasics/slide-22.jpg)

```c
typedef struct {
    int N, terms;
    float* x, *result;
} my_args;

void parallel_sinx(int N, int terms, float* x, float* result)
{
    pthread_t thread_id;
    my_args args;

    args.N = N/2;
    args.terms = terms;
    args.x = x;
    args.result = result;

    // launch second thread, do work on first half of array
    pthread_create(&thread_id, NULL, my_thread_start, &args);

    // do work on second half of array in main thread
    sinx(N - args.N, terms, x + args.N, result + args.N);

    pthread_join(thread_id, NULL);
}

void my_thread_start(void* thread_arg)
{
    my_args* thread_args = (my_args*)thread_arg;
    sinx(args->N, args->terms, args->x, args->result); // do work
}
```

- **分解方式**：按循环迭代分解工作。
- **程序员管理的分配**：
  - **静态分配**（Static assignment）。
  - 以**分块**（blocked）方式将迭代分配给各个 pthread（数组前半部分交由新派生的子线程处理，数组后半部分交由主线程处理）。
- *校注：原课件伪代码中 `my_thread_start` 返回类型简写为 `void`（标准 POSIX 接口为 `void*`），且内部变量名 `thread_args` 在下一行简写为 `args->...`；此处忠实保留原课件代码*。

---

### Slide 23 · 使用 ISPC Tasks 的动态分配

![Slide 23：使用 ISPC Tasks 实现运行时动态分配](/assets/slides/06_progbasics/slide-23.jpg)

```c
void foo(uniform float* input,
         uniform float* output,
         uniform int N)
{
    // create a bunch of tasks
    launch[100] my_ispc_task(input, output, N);
}
```

- **运行时职责**：ISPC 运行时负责将任务动态分配给工作线程（ISPC runtime assign tasks to worker threads）。
- **图示解析**：
  - 中部绘制了一个包含 100 个待执行任务的任务列表（`List of tasks: task 0, task 1, task 2, task 3, task 4, ..., task 99`），上方有一个红色向下箭头指向 `task 4`，标注为「下一任务指针」（`Next task ptr`），表示前 4 个任务已被领取。
  - 底部为 4 个工作线程方框（`Worker thread 0` 至 `Worker thread 3`）。
- **分配策略**（Assignment policy）：每当工作线程完成当前手头的任务后，便会自动检查任务列表，并为自己领取下一个尚未完成的任务。

---

### Slide 24 · 阶段三：编排（Orchestration）位置示意

![Slide 24：四步法中的编排阶段](/assets/slides/06_progbasics/slide-24.jpg)

- 本页在并行程序构建四步法全景图中用红圈高亮标出第三阶段——**编排**（Orchestration），即将分配好任务的独立并行线程组织为彼此协同通信的完整并行程序。

---

### Slide 25 · 编排阶段的核心内容与硬件影响

![Slide 25：编排阶段涵盖的工作、目标与机器细节影响](/assets/slides/06_progbasics/slide-25.jpg)

- **编排涵盖的四项核心任务**（Involves）：
  - **结构化通信**（Structuring communication）；
  - **在必要处添加同步机制以维护依赖关系**（Adding synchronization to preserve dependencies if necessary）；
  - **在内存中合理组织数据结构**（Organizing data structures in memory）；
  - **调度任务的执行顺序**（Scheduling tasks）。
- **核心目标**（Goals）：降低通信与同步开销、保持数据引用的局部性（locality of data reference）、减少额外运行时开销等。
- **底层硬件的影响**：目标机器的体系结构细节会深刻影响上述众多决策——例如，若某台机器上的同步原语代价极高，程序员就应当更稀疏地使用同步。

---

### Slide 26 · 阶段四：映射到硬件（Mapping to hardware）位置示意

![Slide 26：四步法中的硬件映射阶段](/assets/slides/06_progbasics/slide-26.jpg)

- 本页在并行程序构建四步法全景图中用红圈高亮标出第四阶段——**映射**（Mapping），即将并行程序中的逻辑线程映射到并行机器的物理硬件执行单元上。

---

### Slide 27 · 映射到硬件：跨层示例与调度权衡

![Slide 27：硬件映射的典型实例与策略权衡](/assets/slides/06_progbasics/slide-27.jpg)

- **定义**：将逻辑上的「线程（workers）」映射到具体的硬件执行单元（hardware execution units）。
- **三个不同系统层级的映射实例**：
  - **示例 1：由操作系统完成映射**——例如，操作系统将 `pthread` 映射到某个 CPU 核心的硬件执行上下文（HW execution context）。
  - **示例 2：由编译器完成映射**——将 ISPC 程序实例（program instances）映射到 CPU 的 SIMD 向量指令通道（vector instruction lanes）。
  - **示例 3：由硬件完成映射**——（如上周课程所述）GPU 硬件调度器将 CUDA 线程块（thread blocks）映射到各个 GPU 核心。
- **值得关注的两类映射决策权衡**：
  - **将相关的协作线程放置在同一处理器上**：最大化缓存局部性与片上数据共享，最小化跨处理器通信与同步成本。
  - **将无关的互补线程放置在同一处理器上**：例如一个线程受限于内存带宽（bandwidth limited），另一个线程受限于算力（compute limited），将二者共置可更充分地利用硬件资源。

---

### Slide 28 · 思考：分解计算还是分解数据？

![Slide 28：分解计算与分解数据的双重视角](/assets/slides/06_progbasics/slide-28.jpg)

- **图示**：上方再次展示 $N \times N$ 的二维图像数据网格。
- **核心观点**：
  - 通常情况下，一个问题之所以需要大量计算（因而需要并行化），正是因为它涉及处理海量数据。
  - 前文将并行化程序的过程描述为**划分计算**（partitioning computation）的行为。
  - 在许多场景下，将其视为**划分数据**（partitioning data，即「计算随数据走」，computations go with the data）同样完全合理且等价。
  - 然而，仍有许多计算问题中，待完成的工作（「任务」）与数据之间的对应关系并不清晰；在这些场景下，从「划分计算」的视角来思考会更加自然。

---

## 4. 实战案例：二维网格 PDE 求解器与依赖重构

### Slide 29 · 章节过渡：一个完整的并行编程实例

![Slide 29：并行编程实例章节封面](/assets/slides/06_progbasics/slide-29.jpg)

- 本节标题页：**一个并行编程示例**（A parallel programming example）。接下来将以经典的二维网格求解器为例，完整走通分解、分配、编排，并分别用数据并行、共享地址空间和消息传递三种模型加以实现。

---

### Slide 30 · 二维网格偏微分方程（PDE）求解器问题定义

![Slide 30：二维网格 PDE 求解器与五点模板更新](/assets/slides/06_progbasics/slide-30.jpg)

- **问题描述**：在一个 $(N+2) \times (N+2)$ 的二维网格上求解偏微分方程（PDE）。
- **迭代解法**：在网格上反复执行 **Gauss-Seidel 扫描**（Gauss-Seidel sweeps），直至达到收敛条件。
- **五点模板更新公式**：

```c
A[i,j] = 0.2 * (A[i,j] + A[i,j-1] + A[i-1,j]
                + A[i,j+1] + A[i+1,j]);
```

- **图示解析**：虚线框内为待更新的 $N \times N$ 内部网格点，虚线框外的一圈黑点为固定边界条件。左上角高亮展示了一个待更新的橙色内部点及其上、下、左、右 4 个蓝色相邻网格点（4 条箭头指向中心橙色点），直观呈现五点模板的数据依赖。
- *案例来源注记：Culler, Singh, and Gupta*。

---

### Slide 31 · 网格求解器的串行算法伪代码

![Slide 31：网格求解器的串行类 C 伪代码](/assets/slides/06_progbasics/slide-31.jpg)

- **副标题**：下方给出串行算法的类 C 伪代码（C-like pseudocode for sequential algorithm is provided below）。

```c
const int n;
float* A;                    // assume allocated to grid of N+2 x N+2 elements

void solve(float* A) {

    float diff, prev;
    bool done = false;

    while (!done) {                       // outermost loop: iterations
        diff = 0.f;
        for (int i=1; i<n i++) {          // iterate over non-border points of grid
            for (int j=1; j<n; j++) {
                prev = A[i,j];
                A[i,j] = 0.2f * (A[i,j] + A[i,j-1] + A[i-1,j] +
                                 A[i,j+1] + A[i+1,j]);
                diff += fabs(A[i,j] - prev);  // compute amount of change
            }
        }

        if (diff/(n*n) < TOLERANCE)       // quit if converged
            done = true;
    }
}
```

- *校注：原课件外层 `for` 循环中写作 `for (int i=1; i<n i++)`（遗漏了分号，且完整遍历 $N \times N$ 内部点时上界应为 `<= n` 或 `< n+1`）；此处忠实按原课件保留*。
- *案例来源注记：Culler, Singh, and Gupta*。

---

### Slide 32 · 第一步：识别依赖关系（问题分解阶段）

![Slide 32：识别原始 Gauss-Seidel 扫描中的行列真数据依赖](/assets/slides/06_progbasics/slide-32.jpg)

- **依赖关系分析**：在按行优先顺序原地更新数组 `A` 时：
  - **每一行中的每个元素都依赖于其左侧相邻元素**（Each row element depends on element to left，即 `A[i,j-1]` 在本轮扫描中已先被更新）。
  - **每一列中的每个元素都依赖于其上方前一行对应元素**（课件原文写为 Each column depends on previous column / 图中红色竖直向下箭头明确表明每个节点依赖其正上方节点 `A[i-1,j]`）。
- **图示解析**：在 $N \times N$ 内部网格上布满向右和向下的红色有向箭头，刻画了逐点更新时严格的数据流依赖网络。

---

### Slide 33 · 识别依赖：沿反对角线的并行性与局限

![Slide 33：沿反对角线的独立工作及其局限性](/assets/slides/06_progbasics/slide-33.jpg)

- **核心发现**（红色标题）：**沿着反对角线方向存在彼此独立的工作！**（There is independent work along the diagonals!）
  - 图中在原有红色依赖箭头网络上叠加了多条蓝色的左下—右上斜线（反对角线），处于同一条蓝线上的网格点之间不存在相互依赖。
- **有利之处**（Good）：并行性确实存在！
- **一种可能的实现策略**：
  1. 将同一条对角线上的网格单元划分为独立任务；
  2. 并行更新这些网格单元的值；
  3. 当前对角线全部更新完毕后，推进至下一条对角线。
- **不利之处**（Bad）：这种独立工作很难高效利用：
  - 在计算扫描的开始与结束阶段，对角线长度极短，**可用并行度很低**；
  - **同步过于频繁**（每完成一条对角线就需要同步一次）。

---

### Slide 34 · 换个思路：通过重构算法简化并行化

![Slide 34：通过改变算法使问题更易于并行化](/assets/slides/06_progbasics/slide-34.jpg)

- **核心思路**：通过**改变算法本身**，将其转化为更适合并行化的版本，从而大幅提升性能。
  - 具体做法：改变网格单元的更新顺序。
  - 新算法依然会迭代收敛到（近似）相同的解，只是收敛路径有所不同。
  - 注意：迭代过程中计算出的中间浮点数值会与原串行顺序不同，但最终结果仍然会收敛至允许的误差阈值（error threshold）之内。
  - **领域知识的重要性**：确实，我们需要具备求解线性方程组的 **Gauss-Seidel 方法** 这一领域知识，才能判断这种更新顺序的重排对该应用而言是数学上合法且允许的。

---

### Slide 35 · 新方法：基于红黑着色重排网格更新顺序

![Slide 35：红黑着色网格更新策略](/assets/slides/06_progbasics/slide-35.jpg)

- **图示解析**：整个 $(N+2) \times (N+2)$ 网格按国际象棋棋盘格交替染为**红色**与**黑色**。观察左上角任意一个红点，指向它的上、下、左、右 4 个邻居全部为黑点；反之，任意一个黑点的 4 个邻居也全部为红点。
- **并行迭代步骤**：
  1. **并行更新所有红点**（Update all red cells in parallel，红点之间零依赖）；
  2. 待所有红点更新完成后，**并行更新所有黑点**（Update all black cells in parallel，严格尊重黑点对最新红点值的依赖）；
  3. 不断重复上述两步，直至算法收敛（Repeat until convergence）。

---

### Slide 36 · 工作分配方案对比：分块分配 vs 交错分配

![Slide 36：分块分配与交错分配方案对比](/assets/slides/06_progbasics/slide-36.jpg)

- **图示解析**（以 12 行网格分配给 4 个处理器 `P1`–`P4` 为例）：
  - **左侧：分块分配**（Blocked Assignment）：每个处理器分得连续的 3 行——`P1` 负责第 1–3 行，`P2` 负责第 4–6 行，`P3` 负责第 7–9 行，`P4` 负责第 10–12 行。
  - **右侧：交错分配**（Interleaved Assignment）：按行循环轮流分配——第 1、5、9 行归 `P1`，第 2、6、10 行归 `P2`，第 3、7、11 行归 `P3`，第 4、8、12 行归 `P4`。
- **关键提问**：哪一种分配方式更好？这真的重要吗？（Which is better? Does it matter?）
- **回答**：取决于运行该程序的目标计算机系统（it depends on the system this program is running on）。

---

### Slide 37 · 审视红黑求解器的依赖关系与数据流

![Slide 37：红黑求解器每次迭代的数据流与同步步骤](/assets/slides/06_progbasics/slide-37.jpg)

- **单次完整迭代的 7 个步骤**：
  1. 并行执行红点更新；
  2. 等待所有处理器完成红点更新（Wait）；
  3. **将更新后的红点数据通信给其他处理器**（红色高亮）；
  4. 并行执行黑点更新；
  5. 等待所有处理器完成黑点更新（Wait）；
  6. **将更新后的黑点数据通信给其他处理器**（红色高亮）；
  7. 重复上述过程。
- **右侧执行时序图解析**：4 条向下的黑色粗箭头代表处理器 `P1`、`P2`、`P3`、`P4` 的时间线。依次穿过灰色横条 `Compute red cells`、黄色同步条 `Wait`、相邻处理器间交叉的红色双向数据交换箭头、灰色横条 `Compute black cells`、第二个黄色同步条 `Wait`，以及相邻处理器间交叉的黑色双向数据交换箭头。

---

### Slide 38 · 不同分配方案引发的通信量对比

![Slide 38：分块分配与交错分配的通信量对比](/assets/slides/06_progbasics/slide-38.jpg)

- **图例说明**：灰色阴影条代表**每次迭代中必须发送给处理器 `P2` 的数据**（data that must be sent to P2 each iteration）。
- **定量对比**：
  - **左侧（分块分配）**：`P2` 拥有连续的第 4–6 行，其内部第 5 行的上下邻居全在 `P2` 本地，唯有边界处需要邻居数据——因此每轮迭代仅需接收 **2 行**数据（`P1` 的最底行与 `P3` 的最顶行）。
  - **右侧（交错分配）**：`P2` 拥有的每一行（第 2、6、10 行）的上下紧邻行全部分属 `P1` 和 `P3`——因此每轮迭代必须接收高达 **6 行**数据（`P1` 的全部 3 行与 `P3` 的全部 3 行）。
- **核心结论**：**分块分配**（Blocked assignment）在处理器之间需要通信传输的数据量远少于交错分配。

---

## 5. 数据并行模型实现

### Slide 39 · 章节过渡：求解器的数据并行表达

![Slide 39：数据并行模型实现章节封面](/assets/slides/06_progbasics/slide-39.jpg)

- 本节标题页：**求解器的数据并行表达**（Data-parallel expression of solver）。

---

### Slide 40 · 二维网格求解器的数据并行伪代码

![Slide 40：二维网格求解器的数据并行实现与四步法对应关系](/assets/slides/06_progbasics/slide-40.jpg)

- **注记**：为简化伪代码展示，此处仅写出红点更新部分（just showing red-cell update）。

```c
const int n;
float* A = allocate(n+2, n+2));   // allocate grid

void solve(float* A) {

    bool done = false;
    float diff = 0.f;
    while (!done) {
        for_all (red cells (i,j)) {
            float prev = A[i,j];
            A[i,j] = 0.2f * (A[i-1,j] + A[i,j-1] + A[i,j] +
                             A[i+1,j] + A[i,j+1]);
            reduceAdd(diff, abs(A[i,j] - prev));
        }

        if (diff/(n*n) < TOLERANCE)
            done = true;
    }
}
```

- **右侧红字四步法标注解析**：
  - **分解**（Decomposition，红框指向 `for_all (red cells (i,j))`）：每个独立的网格元素构成一份独立的工作任务。
  - **分配**（Assignment）：`???`——完全对程序员隐藏，由底层系统自主决定。
  - **编排——内置通信原语**（红箭头指向 `reduceAdd`）：由系统自动处理（使用系统内置的规约通信原语 `reduceAdd`）。
  - **编排——隐式同步屏障**（红箭头指向 `for_all` 闭合花括号 `}`）：由系统自动处理——`for_all` 代码块的结束处隐含一次全局等待（implicit wait），确保所有工作线程执行完毕后才返回至串行控制流。
- *案例来源注记：Culler, Singh, and Gupta*。

---

## 6. 共享地址空间（SPMD）模型实现与同步优化

### Slide 41 · 章节过渡：共享地址空间（SPMD 线程）表达

![Slide 41：共享地址空间模型实现章节封面](/assets/slides/06_progbasics/slide-41.jpg)

- 本节标题页：**求解器的共享地址空间（结合 SPMD 线程）表达**（Shared address space (with SPMD threads) expression of solver）。

---

### Slide 42 · 共享地址空间与 SPMD 执行模型中的同步原语

![Slide 42：共享地址空间 SPMD 模型的同步原语](/assets/slides/06_progbasics/slide-42.jpg)

- **副标题**：SPMD（单程序多数据）执行模型（SPMD execution model）。
- **核心要点**：
  - **程序员必须显式负责同步**（Programmer is responsible for synchronization）。
  - **两类最常用的同步原语**：
    - **锁**（Locks）：提供互斥（mutual exclusion）机制，保证同一时刻最多只有一个线程进入临界区（critical region）。
    - **屏障**（Barriers）：阻塞等待，直到所有参与线程均到达该同步点。
- **右侧图示**：沿用 4 个处理器（`P1`–`P4`）的红黑迭代执行时序图，黄色 `Wait` 横条正对应需要由程序员显式插入的屏障同步点。

---

### Slide 43 · 共享地址空间求解器（SPMD 初始版本伪代码）

![Slide 43：共享地址空间求解器 SPMD 初始版本伪代码](/assets/slides/06_progbasics/slide-43.jpg)

```c
int     n;                  // grid size
bool    done = false;
float   diff = 0.0;
LOCK    myLock;
BARRIER myBarrier;

// allocate grid
float* A = allocate(n+2, n+2);

void solve(float* A) {

    int threadId = getThreadId();
    int myMin = 1 + (threadId * n / NUM_PROCESSORS);
    int myMax = myMin + (n / NUM_PROCESSORS)

    while (!done) {
        diff = 0.f;
        barrier(myBarrier, NUM_PROCESSORS);
        for (j=myMin to myMax) {
            for (i = red cells in this row) {
                float prev = A[i,j];
                A[i,j] = 0.2f * (A[i-1,j] + A[i,j-1] + A[i,j] +
                                 A[i+1,j], A[i,j+1]);
                lock(myLock)
                diff += abs(A[i,j] - prev));
                unlock(myLock);
            }
        }
        barrier(myBarrier, NUM_PROCESSORS);
        if (diff/(n*n) < TOLERANCE)      // check convergence, all threads get same answer
            done = true;
        barrier(myBarrier, NUM_PROCESSORS);
    }
}
```

- **图中标注解析**：
  - **灰色虚线框**（全局变量区）：假定这些变量均为所有线程共享可见的全局变量（global variables accessible to all threads）。
  - **黑色箭头指向 `solve` 函数**：假定全体线程均执行同一个 `solve` 函数（SPMD 风格）。
  - **红框指向 `getThreadId()`**：每个 SPMD 实例获取到的 `threadId` 值各不相同，用于计算当前线程所负责处理的网格区域。
  - **双红箭头指向 `myMin`/`myMax` 与 `for (j=myMin to myMax)`**：每个线程自行计算其负责更新的连续行范围（分块分配）。
  - **红框标出内层加锁区**：对全局误差 `diff` 的更新被包裹在 `lock(myLock)` 与 `unlock(myLock)` 之间。
- *校注：原课件伪代码中保留了若干笔误（例如 `A[i+1,j], A[i,j+1]` 中间的逗号实为 `+`，以及个别缺失的分号与多余右括号），此处忠实保留原貌*。
- *案例来源注记：Culler, Singh, and Gupta*。

---

### Slide 44 · 回顾：为什么必须保证互斥？

![Slide 44：回顾并发读改写引发的数据竞争与互斥必要性](/assets/slides/06_progbasics/slide-44.jpg)

- **底层指令拆解**：每个线程在执行 `diff += delta` 时，在寄存器与内存层面实际执行三条指令：
  1. 将内存中 `diff` 的值加载到寄存器 `r1`（`r1 ← diff`）；
  2. 将寄存器 `r2` 加到寄存器 `r1`（`r1 ← r1 + r2`）；
  3. 将寄存器 `r1` 的值写回内存 `diff`（`diff ← r1`）。
- **一种可能的交错执行序列**（假定初始值 `diff = 0`，`r2 = 1`）：

| 步骤 | 线程 `T0` | 线程 `T1` | 执行状态说明 |
| --- | --- | --- | --- |
| 1 | `r1 ← diff` | | `T0` 读入数值 `0` |
| 2 | | `r1 ← diff` | `T1` 读入数值 `0` |
| 3 | `r1 ← r1 + r2` | | `T0` 将其本地 `r1` 设为 `1` |
| 4 | | `r1 ← r1 + r2` | `T1` 将其本地 `r1` 设为 `1` |
| 5 | `diff ← r1` | | `T0` 将 `1` 写回 `diff` |
| 6 | | `diff ← r1` | `T1` 将 `1` 写回 `diff`（一次累加丢失，正确结果本应为 `2`） |

- **结论**：必须将这三条指令作为一个**原子操作**（atomic）整体执行，不容打断。

---

### Slide 45 · 保障原子性的三种常见机制

![Slide 45：保障原子性的三种常见机制](/assets/slides/06_progbasics/slide-45.jpg)

1. **在临界区外包裹互斥锁的加锁/解锁操作**（Lock/unlock mutex around a critical section）：

```c
LOCK(mylock);
// critical section
UNLOCK(mylock);
```

2. **部分编程语言对代码块原子性提供一等语言级支持**（Some languages have first-class support for atomicity of code blocks）：

```c
atomic {
    // critical section
}
```

3. **调用硬件支持的原子读-改-写内建指令**（Intrinsics for hardware-supported atomic read-modify-write operations）：

```c
atomicAdd(x, 10);
```

---

### Slide 46 · 性能诊断：SPMD 初始版本存在什么性能隐患？

![Slide 46：SPMD 初始版本的性能隐患提问](/assets/slides/06_progbasics/slide-46.jpg)

- **课堂提问**：你能发现这段共享地址空间求解器实现中潜藏的性能问题吗？（Do you see a potential performance problem with this implementation?）
- **红框高亮位置**：问题精准指向最内层 `(i, j)` 循环体内的：

```c
lock(myLock)
diff += abs(A[i,j] - prev));
unlock(myLock);
```

- **问题根源**：每更新一个网格元素都要争抢一次全局锁 `myLock`，导致极其严重的锁竞争（lock contention）以及所有处理器核心的串行化停顿，彻底抵消了并行计算的收益。
- *案例来源注记：Culler, Singh, and Gupta*。

---

### Slide 47 · 性能优化：局部累加后再执行全局规约

![Slide 47：通过线程局部累加优化大幅降低加锁频次](/assets/slides/06_progbasics/slide-47.jpg)

- **优化策略**：先在每个线程本地累加局部和（partial sum），在本轮迭代结束时再执行一次全局规约（Improve performance by accumulating into partial sum locally, then complete reduction globally at the end of the iteration）。

```c
int     n;                  // grid size
bool    done = false;
float   diff = 0.0;
LOCK    myLock;
BARRIER myBarrier;

// allocate grid
float* A = allocate(n+2, n+2);

void solve(float* A) {
    float myDiff;
    int threadId = getThreadId();
    int myMin = 1 + (threadId * n / NUM_PROCESSORS);
    int myMax = myMin + (n / NUM_PROCESSORS)

    while (!done) {
        float myDiff = 0.f;
        diff = 0.f;
        barrier(myBarrier, NUM_PROCESSORS);
        for (j=myMin to myMax) {
            for (i = red cells in this row) {
                float prev = A[i,j];
                A[i,j] = 0.2f * (A[i-1,j] + A[i,j-1] + A[i,j] +
                                 A[i+1,j], A[i,j+1]);
                myDiff += abs(A[i,j] - prev));
            }
        lock(myLock);
        diff += myDiff;
        unlock(myLock);
        barrier(myBarrier, NUM_PROCESSORS);
        if (diff/(n*n) < TOLERANCE)      // check convergence, all threads get same answer
            done = true;
        barrier(myBarrier, NUM_PROCESSORS);
    }
}
```

- **图中红色标注解析**：
  - 红色箭头指向 `myDiff += abs(A[i,j] - prev));`：计算每个工作线程私有的局部和（compute per worker partial sum），无需任何加锁。
  - 红框与箭头指向外移后的 `lock(myLock); diff += myDiff; unlock(myLock);`：现在**每个线程每轮迭代只需加锁一次**，而非每次 `(i,j)` 内层循环迭代都加锁！（Now only lock once per thread, not once per `(i,j)` loop iteration!）
- *校注：原课件中 `for (j=myMin to myMax) {` 处漏写了一个闭合大括号 `}`，其真实语义是 `lock(myLock)` 位于外层 `j` 循环结束之后；另外原课件 `while` 循环体首行 `float myDiff = 0.f;` 遮蔽了外部声明的 `myDiff`，属于课件伪代码笔误*。
- *案例来源注记：Culler, Singh, and Gupta*。

---

### Slide 48 · 屏障同步原语（Barrier）深度解析

![Slide 48：屏障同步原语的语义与阶段划分](/assets/slides/06_progbasics/slide-48.jpg)

- **接口形式**：`barrier(num_threads)`
- **核心语义**：
  - 屏障是一种**保守的**（conservative）依赖表达方式。
  - 屏障将并行计算清晰地划分为前后相继的若干**阶段**（phases）。
  - 强顺序保证：**所有线程在屏障之前的全部计算必须全部完成，任何线程才能开始执行屏障之后的任何计算**。
- **右侧图示**：4 条线程时间线（`P1`–`P4`）被两条标有 `Barrier` 的黄色横条隔开，明确界定了 `Compute red cells`、数据交换与 `Compute black cells` 的阶段边界。

---

### Slide 49 · 深入思考：为什么循环体中需要三个屏障？

![Slide 49：剖析共享地址空间求解器中三个屏障的作用](/assets/slides/06_progbasics/slide-49.jpg)

- **课堂提问**：为什么上述 `while` 循环体内一共出现了**三个屏障**（图中三个红色矩形框分别标出三处 `barrier(myBarrier, NUM_PROCESSORS);`）？
- **逐一剖析三处屏障缺一不可的原因**：
  1. **第 1 个屏障**（紧接 `diff = 0.f;` 之后）：防止某个执行较快的线程完成网格更新并把 `myDiff` 累加到全局 `diff` 后，另一个执行较慢的线程才执行到 `diff = 0.f;`，把前者刚写入的结果意外清零。
  2. **第 2 个屏障**（紧接 `unlock(myLock);` 之后）：确保所有线程均已完成网格点更新以及全局 `diff` 累加，之后各个线程读取 `diff` 进行收敛判断时才能看到完整且一致的总误差值。
  3. **第 3 个屏障**（紧接 `if (diff/(n*n) < TOLERANCE) done = true;` 之后）：确保所有线程都已经读完当前轮次的 `diff` 并完成 `done` 的判定，防止跑得快的线程抢先进入下一轮 `while` 循环把 `diff` 重置为 `0.f`，从而破坏慢线程的收敛检查。
- *案例来源注记：Culler, Singh, and Gupta*。

---

### Slide 50 · 同步优化：共享地址空间求解器的单屏障版本

![Slide 50：通过三副本 diff 数组将三屏障缩减为单屏障](/assets/slides/06_progbasics/slide-50.jpg)

- **核心优化思想**（Idea）：
  - 在连续的循环迭代中**轮换使用不同的 `diff` 变量副本**，从而消除跨迭代的写后读/读后写（反依赖与输出依赖）冲突！
  - **用内存空间换取依赖消除**（Trade off footprint for removing dependencies!）——这是并行编程中极其常见且实用的经典技巧。

```c
int     n;               // grid size
bool    done = false;
LOCK    myLock;
BARRIER myBarrier;
float diff[3];           // global diff, but now 3 copies

float *A = allocate(n+2, n+2);

void solve(float* A) {
    float myDiff;        // thread local variable
    int index = 0;       // thread local variable

    diff[0] = 0.0f;
    barrier(myBarrier, NUM_PROCESSORS);  // one-time only: just for init

    while (!done) {
        myDiff = 0.0f;
        //
        // perform computation (accumulate locally into myDiff)
        //
        lock(myLock);
        diff[index] += myDiff;           // atomically update global diff
        unlock(myLock);
        diff[(index+1) % 3] = 0.0f;
        barrier(myBarrier, NUM_PROCESSORS);
        if (diff[index]/(n*n) < TOLERANCE)
            break;
        index = (index + 1) % 3;
    }
}
```

- **机制解析**：
  - 全局 `diff` 扩展为 3 份副本 `float diff[3]`（红字标出），每个线程维护私有索引 `index`（初值为 `0`）。
  - 循环开始前仅执行一次初始化屏障，确保 `diff[0]` 已清零。
  - 在第 `k` 轮迭代中，各线程累加至 `diff[index]`，同时提前将下一轮要用的 `diff[(index+1) % 3]` 清零，随后经过循环体内**唯一的红框屏障**。屏障之后，所有线程安全读取完整的 `diff[index]` 进行收敛判定（若收敛则直接 `break`），而下一轮即便快线程提前进入并清零 `diff[(index+2) % 3]`，也完全不会干扰慢线程仍在读取的 `diff[index]`——这正是需要 **3 份**（而非 2 份）副本的根本原因。
- *案例来源注记：Culler, Singh, and Gupta*。

---

### Slide 51 · 进阶讨论：更精细的依赖表达（点对点同步）

![Slide 51：屏障的保守性与基于标志位的点对点生产者-消费者同步](/assets/slides/06_progbasics/slide-51.jpg)

- **屏障的局限性**：简单易用，但过于保守（粗粒度依赖）——程序运行到屏障之前，所有线程的全部工作都必须完成，任何线程才能开始下一阶段。
- **精细依赖表达的价值**：显式指定具体的点对点依赖关系可以暴露出更多并行性，从而提升性能。
  - **示例**：两个线程 `T0` 与 `T1`，其中一个生产结果，另一个消费该结果：

```c
// Thread T0 (Producer)              // Thread T1 (Consumer)
// produce x, then let T1 know       // do stuff independent
                                     // of x here
x = 1;
flag = 1;                            while (flag == 0);
// do more work here...              print x;
```

- **本质洞察**：上述通过共享变量 `x` 与标志位 `flag` 构建的同步机制，实质上就是实现了一个**长度为 1 的消息队列**（`T0 → [ buffer ] → T1`）。
- **右下角红字警示**：**并非真正的屏障**（Not a real barrier）——`T0` 写入 `flag = 1` 后无需等待 `T1`，可以立刻继续执行后续工作；`T1` 在等待 `flag` 之前也可以并行处理与 `x` 无关的任务（注：在真实弱内存序硬件上还需配合内存栅栏或原子 release/acquire 语义）。

---

### Slide 52 · 小结：两种编程模型下的求解器实现对比

![Slide 52：数据并行与共享地址空间模型下的同步与通信机制对比](/assets/slides/06_progbasics/slide-52.jpg)

本页系统总结了二维网格求解器在前两种编程模型下的核心机制差异：

| 对比维度 | 数据并行编程模型（Data-parallel） | 共享地址空间模型（Shared address space） |
| --- | --- | --- |
| **同步机制**（Synchronization） | 单一逻辑控制流，但 `forall` 循环的各次迭代可由系统自动并行化（`forall` 循环体末尾存在**隐式屏障**） | 访问共享变量必须显式保障互斥（例如使用锁）；使用**显式屏障**表达不同计算阶段之间的依赖关系 |
| **通信机制**（Communication） | 隐式蕴含在内存加载与存储操作中（与共享地址空间类似）；针对更复杂的通信模式提供专用内置原语（如 `reduce`） | 完全隐式蕴含在对共享变量的内存加载与存储（loads/stores）操作中 |

---

## 7. 消息传递模型实现与通信机制

### Slide 53 · 章节过渡：求解器的消息传递表达

![Slide 53：消息传递模型实现章节封面](/assets/slides/06_progbasics/slide-53.jpg)

- 本节标题页：**求解器的消息传递表达**（Message-passing expression of solver）。

---

### Slide 54 · 消息传递架构下的并行网格求解器构想

![Slide 54：消息传递机器的典型硬件配置示意图](/assets/slides/06_progbasics/slide-54.jpg)

- **模型核心特征**：
  - 每个线程（进程）都拥有完全独立的私有地址空间。
    - **不存在共享地址空间抽象**（即没有任何共享变量）。
  - 线程之间全部的通信与同步都必须通过显式发送和接收消息（sending/receiving messages）完成。
- **典型硬件配置示例**：由两台独立工作站组成的集群（你甚至可以直接用 CMU GHC 机房里的机器自行搭建这样一个集群）。
- **下方架构图解析**：两台独立的计算机（`Computer 1` 与 `Computer 2`），各自包含独立的处理器（`Processor`）、本地缓存（`Local Cache`）和本地内存（`Memory`），二者之间仅通过底部的互联网络（`Network`）相连接。

---

### Slide 55 · 消息传递模型：独立私有地址空间的数据划分

![Slide 55：四线程各自拥有独立私有地址空间的网格数据划分](/assets/slides/06_progbasics/slide-55.jpg)

- **图示解析**：
  - 图中展示了一个包含 **4 个线程**（`Thread 1` 至 `Thread 4`）的求解器配置。
  - 整个二维网格数据被划分为 **4 份独立的内存分配**（四个独立的矩形框分别代表 `Thread 1 Address Space` 至 `Thread 4 Address Space`），每份包含 3 行网格点，驻留在对应线程的私有地址空间中（即四个按线程私有的数组）。

---

### Slide 56 · 数据复制与幽灵单元（Ghost Cells）

![Slide 56：消息传递模型中的数据复制与幽灵单元机制](/assets/slides/06_progbasics/slide-56.jpg)

- **核心需求**：由于网格数据分别存放在四个独立的地址空间（四个私有数组）中，为了正确执行程序，现在**必须引入数据复制**（Data replication is now required to correctly execute the program）。
- **示例说明**（右上角）：当红点处理阶段完成后，Thread 1 与 Thread 3 分别向 Thread 2 发送一行边界数据——因为 Thread 2 需要最新的红点数据才能在下一阶段正确更新黑点。
- **幽灵单元定义**（Ghost cells）：指从远程地址空间复制而来的网格单元（图中 Thread 2 地址空间首尾两行以白色空心圆表示，红箭头从 `Thread 1` 底行向下 `Send row`、从 `Thread 3` 顶行向上 `Send row` 写入）。按照习惯说法，幽灵单元中所存放的数据通常被认为由相邻的其他线程所「拥有」（owned）。
- **Thread 2 的接收逻辑伪代码**（右下角）：

```c
float* local_data = allocate(N+2, rows_per_thread+2);

int tid = get_thread_id();
int bytes = sizeof(float) * (N+2);

// receive ghost row cells (white dots)
recv(&local_data[0,0], bytes, tid-1);
recv(&local_data[rows_per_thread+1,0], bytes, tid+1);

// Thread 2 now has data necessary to perform
// future computation
```

---

### Slide 57 · 消息传递版网格求解器完整伪代码

![Slide 57：消息传递版网格求解器伪代码与阶段标注](/assets/slides/06_progbasics/slide-57.jpg)

- **总体特征**：整体结构与共享地址空间版本非常相似，但现在所有的跨线程通信都显式体现在消息的 `send` 与 `recv` 调用之中。

```c
int N;
int tid = get_thread_id();
int rows_per_thread = N / get_num_threads();

float* localA = allocate(rows_per_thread+2, N+2);

// assume localA is initialized with starting values
// assume MSG_ID_ROW, MSG_ID_DONE, MSG_ID_DIFF are constants used as msg ids
//////////////////////////////////////

void solve() {
    bool done = false;
    while (!done) {

        float my_diff = 0.0f;

        if (tid != 0)
            send(&localA[1,0], sizeof(float)*(N+2), tid-1, MSG_ID_ROW);
        if (tid != get_num_threads()-1)
            send(&localA[rows_per_thread,0], sizeof(float)*(N+2), tid+1, MSG_ID_ROW);

        if (tid != 0)
            recv(&localA[0,0], sizeof(float)*(N+2), tid-1, MSG_ID_ROW);
        if (tid != get_num_threads()-1)
            recv(&localA[rows_per_thread+1,0], sizeof(float)*(N+2), tid+1, MSG_ID_ROW);

        for (int i=1; i<rows_per_thread+1; i++) {
            for (int j=1; j<n+1; j++) {
                float prev = localA[i,j];
                localA[i,j] = 0.2 * (localA[i-1,j] + localA[i,j] + localA[i+1,j] +
                                     localA[i,j-1] + localA[i,j+1]);
                my_diff += fabs(localA[i,j] - prev);
            }
        }

        if (tid != 0) {
            send(&mydiff, sizeof(float), 0, MSG_ID_DIFF);
            recv(&done, sizeof(bool), 0, MSG_ID_DONE);
        } else {
            float remote_diff;
            for (int i=1; i<get_num_threads()-1; i++) {
                recv(&remote_diff, sizeof(float), i, MSG_ID_DIFF);
                my_diff += remote_diff;
            }
            if (my_diff/(N*N) < TOLERANCE)
                done = true;
            for (int i=1; i<get_num_threads()-1; i++)
                send(&done, sizeof(bool), i, MSD_ID_DONE);
        }
    }
}
```

- **左侧红色四段式结构标注**：
  1. **向「邻居线程」收发幽灵行**（Send and receive ghost rows to "neighbor threads"，灰底高亮了 4 条 `send`/`recv` 语句）；
  2. **执行网格计算**（与共享地址空间版本的求解器完全一致）；
  3. **所有非 0 号线程将本地 `my_diff` 发送给线程 0，并等待接收 `done` 标志**；
  4. **线程 0 汇总计算全局 `diff`，判定终止条件，并将结果广播发回所有其他线程**。
- *校注：原课件伪代码中 `for (int i=1; i<get_num_threads()-1; i++)` 遗漏了最后一个线程 `get_num_threads()-1`（正确循环条件应为 `< get_num_threads()`），且存在 `mydiff`/`my_diff`、`n`/`N` 与 `MSD_ID_DONE`/`MSG_ID_DONE` 的拼写微差；此处按原课件忠实呈现*。
- *案例来源注记：Culler, Singh, and Gupta*。

---

### Slide 58 · 消息传递示例的工程要点与高层原语

![Slide 58：消息传递求解器的工程要点与高层集合通信原语](/assets/slides/06_progbasics/slide-58.jpg)

- **计算**（Computation）：
  - 数组索引是相对于**本地私有地址空间**的局部坐标，而非全局网格坐标。
- **通信**（Communication）：
  - 完全通过发送和接收消息完成。
  - **批量传输**（Bulk transfer）：每次按**整行**打包通信，而非逐个元素发送，以摊销消息通信的启动开销。
- **同步**（Synchronization）：
  - 同样通过消息的发送与接收隐式完成。
  - 延伸思考：试想如何仅基于消息收发机制来实现互斥锁（mutual exclusion）、屏障（barriers）和条件标志（flags）。
- **高层集合通信原语**：为简化开发，消息传递库（如 MPI）通常会在底层 `send`/`recv` 之上封装更高级的集合原语。例如，上一页末尾繁琐的全局误差规约与广播逻辑可被大幅精简为：

```c
reduce_add(0, &my_diff, sizeof(float));        // add up all my_diffs, return result to thread 0
if (pid == 0 && my_diff/(N*N) < TOLERANCE)
    done = true;
broadcast(0, &done, sizeof(bool), MSG_DONE);   // thread 0 sends done to all threads
```

---

### Slide 59 · 同步（阻塞）发送与接收语义

![Slide 59：同步阻塞式 send 与 recv 的握手时序图](/assets/slides/06_progbasics/slide-59.jpg)

- **`send()` 语义**：当发送方收到确认（acknowledgement），证实消息数据已经落入接收方的地址空间后，该调用才返回。
- **`recv()` 语义**：当接收到的消息数据已经复制到接收方的地址空间，并且已向发送方回发确认（acknowledgement）后，该调用才返回。
- **下方交互时序图解析**：

```text
发送方 (Sender):                                接收方 (Receiver):
-------------------------------------------------------------------------------
调用 SEND(foo)                                  调用 RECV(bar)
将发送方地址空间中缓冲区 'foo' 的数据复制到网络缓冲区
发送消息 (Send message) ──────────────────────► 接收消息 (Receive message)
                                                将数据复制到接收方地址空间的缓冲区 'bar'
接收确认 (Receive ack)  ◄────────────────────── 发送确认 (Send ack)
SEND() 返回                                     RECV() 返回
```

---

### Slide 60 · 思考题：同步收发为何会导致严重问题？如何修复？

![Slide 60：同步收发下的死锁问题思考题](/assets/slides/06_progbasics/slide-60.jpg)

- **核心问题**：如果 Slide 57 中的消息传递求解器底层使用的是**同步（阻塞式）`send`/`recv`**，其实现就会存在一个极其严重的问题！
  - **为什么？**（Why?）
  - **在仍然坚持使用同步 `send`/`recv` 的前提下，该如何修复它？**（How can we fix it? while still using synchronous send/recv）
- **原理解析（衔接下一页）**：在 Slide 57 中，**所有线程都在第一时间先调用 `send()`，随后才调用 `recv()`**。在同步阻塞语义下，每个线程的 `send()` 都在等待相邻线程调用 `recv()` 并回发确认，但所有相邻线程本身也都卡在各自的 `send()` 调用中，无人能推进到 `recv()`，最终导致全系统**永久死锁**（Deadlock）。

---

### Slide 61 · 修复死锁后的消息传递求解器（奇偶配对通信）

![Slide 61：通过奇偶配对通信打破死锁的消息传递求解器](/assets/slides/06_progbasics/slide-61.jpg)

- **修复策略**：采用**奇偶配对**（Even-Odd Pairing）调整相邻线程的收发顺序，彻底消除循环等待：
  - **偶数编号线程**（Even-numbered threads）：**先发后收**（先 `sendDown(); recvDown();`，再 `sendUp(); recvUp();`）；
  - **奇数编号线程**（Odd-numbered threads）：**先收后发**（先 `recvUp(); sendUp();`，再 `recvDown(); sendDown();`）。

```c
int N;
int tid = get_thread_id();
int rows_per_thread = N / get_num_threads();

float* localA = allocate(rows_per_thread+2, N+2);

// assume localA is initialized with starting values
// assume MSG_ID_ROW, MSG_ID_DONE, MSG_ID_DIFF are constants used as msg ids
//////////////////////////////////////

void solve() {
    bool done = false;
    while (!done) {

        float my_diff = 0.0f;

        if (tid % 2 == 0) {
            sendDown(); recvDown();
            sendUp();   recvUp();
        } else {
            recvUp();   sendUp();
            recvDown(); sendDown();
        }

        for (int i=1; i<rows_per_thread-1; i++) {
            for (int j=1; j<n+1; j++) {
                float prev = localA[i,j];
                localA[i,j] = 0.2 * (localA[i-1,j] + localA[i,j] + localA[i+1,j] +
                                     localA[i,j-1] + localA[i,j+1]);
                my_diff += fabs(localA[i,j] - prev);
            }
        }

        if (tid != 0) {
            send(&mydiff, sizeof(float), 0, MSG_ID_DIFF);
            recv(&done, sizeof(bool), 0, MSG_ID_DONE);
        } else {
            float remote_diff;
            for (int i=1; i<get_num_threads()-1; i++) {
                recv(&remote_diff, sizeof(float), i, MSG_ID_DIFF);
                my_diff += remote_diff;
            }
            if (my_diff/(N*N) < TOLERANCE)
                done = true;
            if (int i=1; i<gen_num_threads()-1; i++)
                send(&done, sizeof(bool), i, MSD_ID_DONE);
        }
    }
}
```

- **左下角通信时序图解析**（`T0` 至 `T5` 共 6 个线程，横轴为时间 `time`）：
  1. **第一拍**：偶数线程向下发送（`T0→T1`、`T2→T3`、`T4→T5`，红色向下 `send` 箭头），奇数线程向上接收（黑色向上箭头），完美配对不阻塞；
  2. **第二拍**：奇数线程向上回发（`T1→T0`、`T3→T2`、`T5→T4`，红色向上 `send` 箭头），偶数线程向下接收（黑色向下箭头）；
  3. **第三拍**：偶数线程向上发送（`T2→T1`、`T4→T3`，红色向上 `send` 箭头），奇数线程向下接收（黑色向下箭头）；
  4. **第四拍**：奇数线程向下回发（`T1→T2`、`T3→T4`，红色向下 `send` 箭头），偶数线程向上接收（黑色向上箭头）。
  - 经过四拍无死锁握手，所有线程均安全完成了上下边界幽灵行的双向交换。
- *校注：原课件右侧伪代码末尾包含几处明显笔误（`i<rows_per_thread-1` 应为 `+1`，`if (int i=1; i<gen_num_threads()-1; i++)` 实为 `for` 与 `get_num_threads()`）；此处忠实保留原课件内容并作校注说明*。
- *案例来源注记：Culler, Singh, and Gupta*。

---

### Slide 62 · 非阻塞异步发送与接收（Non-blocking Asynchronous Send/Recv）

![Slide 62：非阻塞异步 send 与 recv 的并发执行时序图](/assets/slides/06_progbasics/slide-62.jpg)

- **`send()` 语义**：**调用立即返回**（call returns immediately）。
  - 在消息发送完成前，调用线程**不得修改**传入 `send()` 的缓冲区数据，因为底层消息处理正与应用线程并发执行。
  - 调用线程在等待消息发送完成的期间，可以继续执行其他计算工作（实现计算与通信重叠）。
- **`recv()` 语义**：**登记未来接收消息的意图，并立即返回**（posts intent to receive in the future, returns immediately）。
  - 通过调用 `checksend()`、`checkrecv()` 来查询发送或接收的实际完成状态。
  - 调用线程在等待消息到达期间，同样可以继续执行其他计算工作。
- **下方并发时序图解析**（**图中红色文字表示与应用线程并发执行的后台操作**，`RED TEXT = executes concurrently with application thread`）：

```text
发送方 (Sender):                                接收方 (Receiver):
-------------------------------------------------------------------------------
调用 SEND(foo)                                  调用 RECV(bar)
SEND 立即返回句柄 h1                            RECV(bar) 立即返回句柄 h2

[后台并发] 将 'foo' 数据复制到网络缓冲区
[后台并发] 发送消息 ──────────────────────────► [后台并发] 接收消息
                                                [后台并发] 消息库将数据复制到 'bar'

调用 CHECKSEND(h1)                              调用 CHECKRECV(h2)
// 若消息已发出，此时线程可安全修改 'foo'        // 若消息已收妥，此时线程可安全访问 'bar'
```

---

## 8. 总结

### Slide 63 · 本讲总结

![Slide 63：本讲核心要点总结与后续预告](/assets/slides/06_progbasics/slide-63.jpg)

- **Amdahl 定律**（Amdahl's Law）
  - 并行化所能带来的整体最大加速比，严格受限于程序中必须串行执行的比例。
- **创建并行程序的四个核心方面**（Aspects of creating a parallel program）
  - **分解**（Decomposition）以创造彼此独立的工作任务、**分配**（Assignment）任务给工作者、**编排**（Orchestration）以协调各工作者对任务的处理与通信同步、以及**映射**（Mapping）到底层物理硬件。
  - 在接下来的课程中，我们将深入探讨如何在每个阶段做出高质量的工程决策（在实践中，这四个阶段高度相互关联）。
- **今日聚焦**（Focus today）：**识别依赖关系**（identifying dependencies）。
- **近期预告**（Focus soon）：**识别局部性、减少同步开销**（identifying locality, reducing synchronization）。
