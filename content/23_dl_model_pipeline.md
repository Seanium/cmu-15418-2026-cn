本讲对应 CMU 15-418/15-618（Fall 2026）第 23 讲讲义 **Parallel Deep Learning (Model & Pipeline Parallelism)**（共 34 页幻灯片，采用斯坦福大学 Zhihao Jia 教授“自动化机器学习加速方法”系列课程素材）。继前序课程介绍[数据并行](../21_dl_data_parallel/)之后，本讲从单张 GPU 显存容量瓶颈出发，系统深入地剖析大规模深度神经网络训练中的**模型并行**（Model Parallelism）与**流水线模型并行**（Pipeline Model Parallelism）技术：从计算图子图切分与强化学习自动设备放置（ColocRL），到层内**张量模型并行**（Tensor Model Parallelism）的两种切分范式及其精确通信代价分析，再到卷积神经网络（CNN）的混合并行策略、GPipe 微批次流水线调度与气泡率建模，并最终落脚于 DeepSpeed 3D 混合并行与 Megatron-LM 对大规模 Transformer 架构的 512 卡高效扩展实践。

## 一、课程引入与数据并行回顾（Slides 01–03）

### Slide 01 · 课程标题：并行深度学习（模型并行与流水线并行）

![Slide 01：课程标题与授课信息](/assets/slides/23_dl_model_pipeline/slide-01.jpg)

- **第 23 讲（Lecture 23）**：并行深度学习——模型并行与流水线并行（Parallel Deep Learning: Model & Pipeline Parallelism）
- **课程名称**：并行计算机体系结构与编程（Parallel Computer Architecture and Programming）
- **课程编号与学期**：CMU 15-418/15-618，2026 年秋季学期（Fall 2026）

### Slide 02 · 回顾：数据并行（Data Parallelism）

![Slide 02：数据并行的三步执行流程与小批量随机梯度下降公式](/assets/slides/23_dl_model_pipeline/slide-02.jpg)

在分布式深度学习训练中，**数据并行**（Data Parallelism）是最基础的并行化范式。其数学本质是在多张 GPU 上协同执行小批量随机梯度下降（Mini-Batch SGD）参数更新：

$$w_i := w_i - \gamma \nabla L(w_i) = w_i - \frac{\gamma}{n} \sum_{j=1}^{n} \nabla L_j(w_i)$$

其中，$w_i$ 表示第 $i$ 次迭代时的模型参数，$\gamma$ 为学习率，$n$ 为批次内的样本分片（或设备）数量，$L_j(w_i)$ 为第 $j$ 份数据上的损失函数。图中左侧橙色方框重点标出了需要跨设备协同计算的梯度均值项 $\frac{\gamma}{n}\sum_{j=1}^{n}\nabla L_j(w_i)$。

如图中从左到右的数据流所示，数据并行包含三个核心步骤：

1. **将训练数据划分为多个批次**（Partition training data into batches）：将左侧的训练数据集（Training Dataset）切分为不同颜色标示的数据子批次，分别送往 $\text{GPU } 1$、$\text{GPU } 2$、$\dots$、$\text{GPU } N$。
2. **在每张 GPU 上独立计算各自批次的梯度**（Compute the gradients of each batch on a GPU）：每张 GPU 都持有完整的机器学习模型（ML Model）副本，独立对分得的数据批次执行前向传播与反向传播，算出局部梯度 $\nabla L_j(w_i)$。
3. **跨 GPU 聚合梯度**（Aggregate gradients across GPUs）：所有 GPU 将本地计算得到的梯度送入右侧的**梯度聚合模块**（Gradients Aggregation，如 AllReduce 或参数服务器）进行汇总求平均，再完成同步参数更新。

### Slide 03 · 回顾：数据并行的核心局限

![Slide 03：数据并行中每张 GPU 复制完整模型导致的显存容量瓶颈](/assets/slides/23_dl_model_pipeline/slide-03.jpg)

尽管数据并行实现直观、计算扩展性好，但它存在一个根本性的内存瓶颈：

- **每张 GPU 都需要保存整个模型的一份完整副本**（Each GPU saves a replica of the entire model）：如右侧示意图所示，$\text{GPU } 1$ 到 $\text{GPU } N$ 内部均重复存放着完整的模型计算图及全部权重、梯度与优化器状态。
- **无法训练超出单卡 GPU 设备显存容量的大型模型**（Cannot train large models that exceed GPU device memory）：一旦模型规模突破单卡显存上限，单纯增加 GPU 数量并采用数据并行将无能为力，必须转向能够切分模型状态的并行策略。

## 二、模型并行与设备放置挑战（Slides 04–07）

### Slide 04 · 模型并行（Model Parallelism）的基本原理

![Slide 04：模型并行将计算图切分为子图分配至不同 GPU 并在边界传输中间激活](/assets/slides/23_dl_model_pipeline/slide-04.jpg)

为突破单卡显存限制，**模型并行**（Model Parallelism）采取了与数据并行截然不同的切分维度：

- **将单个模型切分为多个子图，并分配到不同的设备上执行**（Split a model into multiple subgraphs and assign them to different devices）。
- **图示解析**：
  - 左侧原本完整的 ML Model 计算图被划分为蓝色虚线框（前半子图）与绿色虚线框（后半子图）两部分；训练数据集（Training Dataset）不再按卡切分（图中以黑色整堆样本表示）。
  - 经蓝色大箭头（Model Parallelism）映射后，**GPU 1** 仅负责执行前半子图，**GPU 2** 仅负责执行后半子图。
  - **设备间传输中间结果**（Transfer intermediate results between devices）：前向传播时，GPU 1 通过蓝色折线箭头将其子图输出的边界激活值发送给 GPU 2（对应 GPU 2 输入端的橙色虚线圆节点）；反向传播时，GPU 2 将边界激活梯度沿相反方向回传给 GPU 1。
  - **无需同步参数梯度**（No synchronization of gradients）：由于不同 GPU 负责的参数子集互不相交，每张卡仅在本地更新自己所持有子图的权重，不存在跨卡权重梯度归约开销。
  - 左下角橙色方框再次给出标准 SGD 公式 $w_i := w_i - \gamma \nabla L(w_i) = w_i - \frac{\gamma}{n}\sum_{j=1}^{n}\nabla L_j(w_i)$，表明模型并行在数学语义上与单卡串行训练严格等价。

### Slide 05 · 模型并行中的设备放置极具挑战性

![Slide 05：在 4 张 GPU 上为循环神经网络（RNN）与卷积神经网络（CNN）分配设备的复杂拓扑示例](/assets/slides/23_dl_model_pipeline/slide-05.jpg)

在实际工程中，**为模型并行寻找最优的设备放置方案极具挑战性**（Device Placement for Model Parallelism is Challenging）。本页通过两幅真实的多卡放置结果图直观揭示了这一难题（红、绿、蓝、黄四种颜色分别代表 4 张不同的 GPU）：

- **上图——在 4 张 GPU 上以模型并行训练循环神经网络**（Model parallelism: training a recurrent neural network on 4 GPUs）：图中展示了一个展开为 6 层 $\times$ 25 个时间步的二维网格状 RNN 计算图（横向箭头为时间步依赖，纵向箭头为层间依赖）。可以看到，高性能的设备分配绝非简单的“按层均分”或“按时间均分”，而是呈现出高度不规则的块状交错分布，以同时平衡各卡算力负载、显存占用与跨卡通信延迟。
- **下图——在 4 张 GPU 上以模型并行训练卷积神经网络**（原文标注为 Model parallelism: training a conventional neural network on 4 GPUs，此处 conventional 为 convolutional 的笔误，图示为典型的 Inception 多分支 CNN 架构）：网络前段为串行主干，中后段包含十余个多路并行分支模块，并在右下方引出一条辅助分类器分支。面对如此复杂的有向无环图（DAG）拓扑，4 张 GPU 的算子颜色分配高度非直观，依靠人工启发式规则几乎无法逼近全局最优。

### Slide 06 · 利用机器学习优化机器学习的设备放置（ColocRL）

![Slide 06：利用强化学习自动优化设备放置的闭环框架及 ColocRL 神经网络架构](/assets/slides/23_dl_model_pipeline/slide-06.jpg)

面对手工设计设备放置策略的困境，学术界提出了**利用机器学习优化机器学习系统的设备放置**（Using ML to Optimize Device Placement for ML）的自动化思路：

- **左侧闭环优化框架**：
  1. **强化学习智能体**（RL Agent）根据计算图特征输出一组候选的**设备放置方案**（Device Placement）；
  2. 将该放置方案实际部署到目标**并行计算集群**（Parallel Machine）上执行训练迭代；
  3. 测量真实的**运行时性能**（Runtime Performance，如单步训练耗时）并将其转化为奖励信号（Reward）反馈给 RL Agent；
  4. RL Agent 持续更新策略网络参数，逐步搜索出执行速度更快的设备放置方案。
- **右侧图解——ColocRL 的神经网络架构**（ColocRL's neural architecture）：
  - 采用带注意力机制的序列到序列（Seq2Seq with Attention）模型。
  - **编码器侧**：依次读入计算图中的各个算子 `op1`、`op2`、$\dots$、`op100`；每个算子的**嵌入向量**（Embedding）由三部分特征拼接而成——算子类型（`type`，黄色）、输出张量形状（`output shapes`，白色）与邻接拓扑信息（`adj`，橙色），输入循环单元生成**隐藏状态**（Hidden state）。
  - **注意力与解码器侧**：通过**注意力层**（Attention，紫色）汇聚编码器隐藏状态，解码器以起始符 `<go>` 启动，利用虚线弧箭头将上一步采样的设备决策自回归地送入下一步，最终经 **Softmax** 逐一输出每个算子的目标设备分配：`Device for op1`、`Device for op2`、$\dots$、`Device for op100`。
- *参考文献：Device placement optimization with reinforcement learning. A. Mirhoseini et al.*

### Slide 07 · 结合数据并行与模型并行

![Slide 07：数据并行、模型并行与工作负载划分构成的三维并行空间示意图](/assets/slides/23_dl_model_pipeline/slide-07.jpg)

单一的数据并行或算子级模型并行各有局限，现代大规模分布式训练需要**结合数据并行与模型并行**（Combine Data and Model Parallelism）。

图中以三维坐标系刻画了复合并行空间：

- **纵轴（Model parallelism）**：沿网络层的宽度（神经元/通道维度）将模型切分到不同机器（如上方 Machine 1 / Machine 2 与下方 Machine 3 / Machine 4）。
- **横轴（Workload partitioning）**：沿网络深度方向将前后阶段的计算负载划分至不同机器（左侧绿色 Machine 1、黄色 Machine 3 与右侧蓝色 Machine 2、红色 Machine 4）。
- **景深轴（Data parallelism）**：每个机器区块均由多层重叠的平面堆叠而成，表示在完成模型切分的同时，沿数据批次维度维护多份并行副本，同步提升吞吐量。

## 三、张量模型并行与通信代价分析（Slides 08–13）

### Slide 08 · 张量模型并行（Tensor Model Parallelism）的两种切分范式

![Slide 08：层内张量模型并行的两种矩阵乘法切分方式——输出切分与输出归约](/assets/slides/23_dl_model_pipeline/slide-08.jpg)

相比在算子之间划分计算图的粗粒度模型并行，**张量模型并行**（Tensor Model Parallelism）进一步下沉至单个算子内部：

- **核心定义**：在单个网络层或单个算子**内部**切分参数与梯度（Partition parameters/gradients *within* a layer/operator）。
- **右上角矩阵乘法记号**：以最基础的线性层 $y = x \times W$ 为例，其中 $y$ 为输出张量（output），$x$ 为输入张量（input，形状为 $B \times C$，批次大小为 $B$、特征维为 $C$），$W$ 为权重参数矩阵（parameters）。

在两张 GPU（GPU 1 绿色、GPU 2 蓝色）上，张量模型并行存在两种基本矩阵切分方式：

1. **左下角——张量模型并行：输出切分**（Tensor Model Parallelism: partition output）
   - 前提标注：**每张 GPU 都持有完整的输入张量 $x$**（Each GPU has the entire input）。
   - 将权重矩阵 $W$ 沿**列维度**切分为左右两半 $W_1$ 和 $W_2$，分别存放于 GPU 1 与 GPU 2。
   - GPU 1 计算 $y_1 = x \times W_1$（完整输出 $y$ 的左半列），GPU 2 计算 $y_2 = x \times W_2$（完整输出 $y$ 的右半列）。两张卡的输出在列维度拼接即得完整输出 $y = [y_1, y_2]$。
2. **右下角——张量模型并行：输出归约**（Tensor Model Parallelism: reduce output）
   - 将输入张量 $x$ 沿**列维度**切分为 $x_1$ 和 $x_2$，同时将权重矩阵 $W$ 沿**行维度**切分为上下两半 $W_1$ 和 $W_2$。
   - GPU 1 计算局部部分和 $y_1 = x_1 \times W_1$，GPU 2 计算局部部分和 $y_2 = x_2 \times W_2$（两者均与完整输出 $y$ 形状相同）。
   - 随后通过跨卡逐元素相加（图中 `+` 号）归约得到最终输出：

$$y = y_1 + y_2$$

### Slide 09 · 数据并行 vs. 张量模型并行：数据并行的通信代价

![Slide 09：数据并行在矩阵乘法 y = xW 中的分片方式与三阶段通信代价表](/assets/slides/23_dl_model_pipeline/slide-09.jpg)

为定量比较不同并行策略的通信开销，本页起固定线性层矩阵乘法 $y = x \times W$ 的张量维度（见右上角标注）：输入 $x \in \mathbb{R}^{B \times C_{\text{in}}}$，权重 $W \in \mathbb{R}^{C_{\text{in}} \times C_{\text{out}}}$，输出 $y \in \mathbb{R}^{B \times C_{\text{out}}}$。（注：左下角文字处附注的 $y = Wx$ 为常见线性代数习惯写法，张量通信量结论完全一致。）

在两张 GPU 上采用**数据并行**（Data parallelism）时：

- **张量分布**：输入 $x$ 与输出 $y$ 沿批次维 $B$ 均分为上下两半（每张 GPU 处理 $B / 2$ 个样本，即 $y_1 = x_1 \times W$ 与 $y_2 = x_2 \times W$），而两张 GPU 均保存完整的 $C_{\text{in}} \times C_{\text{out}}$ 权重矩阵 $W$。
- **数据并行的通信代价**（Communication Cost of Data Parallelism）：

| 前向传播（Forward Processing） | 反向传播（Backward Propagation） | 梯度同步（Gradients Sync） |
| :---: | :---: | :---: |
| $0$ | $0$ | $2 \cdot C_{\text{out}} \cdot C_{\text{in}}$ |

- **代价解析**：前向与反向计算均在各卡本地完成，通信量为 $0$；反向结束后，两张 GPU 需对大小为 $C_{\text{out}} \cdot C_{\text{in}}$ 的参数梯度执行跨卡同步（每张卡各发送一份完整梯度给对方，双向总传输量为 $2 \cdot C_{\text{out}} \cdot C_{\text{in}}$）。

### Slide 10 · 数据并行 vs. 张量模型并行：输出切分模式的前向通信代价

![Slide 10：输出切分型张量模型并行从部分输入出发的张量分布与通信代价表](/assets/slides/23_dl_model_pipeline/slide-10.jpg)

考察**张量模型并行——输出切分**（Tensor Model Parallelism: partition output）在 2 张 GPU 上的通信代价：

- **前提假设**（页脚注释 `*`）：假设开始时每张 GPU 仅持有部分输入（Starting with partial Input），例如前一层采用了数据并行（Assume each GPU has part of the input e.g., previous layer uses data parallelism）。图中 $x$ 内部的红色虚线框标识出每张 GPU 初始持有的半份输入（大小为 $\frac{1}{2} B \cdot C_{\text{in}}$）。
- **前向传播通信**：由于 GPU 1 执行 $y_1 = x \times W_1$ 和 GPU 2 执行 $y_2 = x \times W_2$ 都需要完整的 $B \times C_{\text{in}}$ 输入矩阵 $x$，两张卡必须在计算前互传各自缺失的另一半输入（AllGather）。每张卡发送 $\frac{1}{2} B \cdot C_{\text{in}}$，两卡合计前向通信量为 $B \cdot C_{\text{in}}$。
- **张量模型并行的通信代价**（Communication Cost of Tensor Model Parallelism）：

| 前向传播（Forward Processing） | 反向传播（Backward Propagation） | 梯度同步（Gradients Sync） |
| :---: | :---: | :---: |
| $B \cdot C_{\text{in}}$ | $B \cdot C_{\text{in}}$ | $0$ |

### Slide 11 · 数据并行 vs. 张量模型并行：输出切分模式的反向梯度与通信代价

![Slide 11：输出切分型张量模型并行在反向传播阶段的权重梯度与输入梯度推导](/assets/slides/23_dl_model_pipeline/slide-11.jpg)

本页在 Slide 10 的基础上进一步补充了**输出切分模式**在反向传播阶段的梯度计算公式，解释为何其**梯度同步为 $0$** 而**反向传播通信量为 $B \cdot C_{\text{in}}$**：

- **权重梯度本地计算（无需梯度同步）**：
  - GPU 1 已知来自下一层的输出梯度分片 $\frac{dl}{dy_1}$ 以及本地持有的完整输入 $X$，直接算出局部权重梯度 $\frac{dl}{dw_1}$；GPU 2 同理利用 $\frac{dl}{dy_2}$ 直接算出 $\frac{dl}{dw_2}$。
  - 幻灯片左上方给出的示意公式为：
    $$\frac{dl}{dw_1} = X \frac{dl}{dly_1}$$
    （注：原式中的 $dly_1$ 为 $dy_1$ 的笔误；严格按 $y_1 = X W_1$ 的矩阵维度书写，应为 $\frac{\partial l}{\partial W_1} = X^T \frac{\partial l}{\partial y_1}$。）
  - 由于 $W_1$ 与 $W_2$ 分别驻留在 GPU 1 与 GPU 2 上互不重叠，参数梯度**无需跨卡同步**（Gradients Sync = $0$）。
- **输入梯度跨卡归约（产生 $B \cdot C_{\text{in}}$ 反向通信）**：
  - 因为完整输入 $x$ 同时参与了 GPU 1 与 GPU 2 的前向计算，根据多元链式法则，完整的输入梯度必须将两张卡各自算出的局部输入梯度相加。幻灯片右侧给出的示意公式为：
    $$\frac{dl}{dx} = \frac{dl}{dlx_1} + \frac{dl}{dlx_2}$$
    （即 $\frac{\partial l}{\partial x} = \frac{\partial l}{\partial y_1} W_1^T + \frac{\partial l}{\partial y_2} W_2^T$。）
  - 为了让两张 GPU 各自拿到对应前一层部分输入分片（图中红框区域）所需的完整输入梯度，需要执行一次 ReduceScatter 通信：每张卡将另一张卡所负责那半份输入的局部梯度发给对方（每卡发送 $\frac{1}{2} B \cdot C_{\text{in}}$），两卡合计反向传播通信量为 $B \cdot C_{\text{in}}$。

| 前向传播（Forward Processing） | 反向传播（Backward Propagation） | 梯度同步（Gradients Sync） |
| :---: | :---: | :---: |
| $B \cdot C_{\text{in}}$ | $B \cdot C_{\text{in}}$ | $0$ |

- *页脚注释：`*Assume each GPU has part of the input e.g., previous layer uses data parallelism`（假设每张 GPU 仅持有部分输入，例如前一层使用数据并行）。*

### Slide 12 · 数据并行 vs. 张量模型并行：输出归约模式的通信代价

![Slide 12：输出归约型张量模型并行的 AllReduce 通信示意图与通信代价表](/assets/slides/23_dl_model_pipeline/slide-12.jpg)

再来看**张量模型并行——输出归约**（Tensor Model Parallelism: Reduce output，$y = y_1 + y_2$）的通信开销：

- **张量分布**：GPU 1 持有左半列输入 $x_1$ 与上半行权重 $W_1$，计算局部输出 $y_1 = x_1 \times W_1$；GPU 2 持有右半列输入 $x_2$ 与下半行权重 $W_2$，计算局部输出 $y_2 = x_2 \times W_2$。
- **前向传播通信**：图中左侧红色虚线大框标出了 `Allreduce for y1 and y2`——必须对 $y_1$ 和 $y_2$（每个大小均为 $B \cdot C_{\text{out}}$）执行一次跨卡 AllReduce 求和才能得到完整输出 $y = y_1 + y_2$，总通信量为 $2 \cdot B \cdot C_{\text{out}}$。
- **反向传播与梯度同步**：
  - 因为前向 AllReduce 之后两张 GPU 在进入反向传播时均已持有完整的输出梯度 $\frac{\partial l}{\partial y}$，每张卡均可完全独立地计算本地输入梯度 $\frac{\partial l}{\partial x_k} = \frac{\partial l}{\partial y} W_k^T$ 与本地权重梯度 $\frac{\partial l}{\partial W_k} = x_k^T \frac{\partial l}{\partial y}$，因此反向传播通信量为 $0$，梯度同步通信量也为 $0$。

| 前向传播（Forward Processing） | 反向传播（Backward Propagation） | 梯度同步（Gradients Sync） |
| :---: | :---: | :---: |
| $2 \cdot B \cdot C_{\text{out}}$ | $0$ | $0$ |

### Slide 13 · 数据并行与张量模型并行的通信代价横向总结

![Slide 13：数据并行与两种张量模型并行的通信量级及通信对象总结](/assets/slides/23_dl_model_pipeline/slide-13.jpg)

将前述三种并行策略的通信量级（省略常数因子 2）归纳对比如下：

- **数据并行**（Data parallelism）：$C_{\text{out}} \cdot C_{\text{in}} \to$ **同步参数梯度**（Synchronize gradients）。
- **张量模型并行（输出切分）**：$B \cdot C_{\text{in}}$
- **张量模型并行（输出归约）**：$B \cdot C_{\text{out}}$
  - 图中右侧蓝色大括号将两种张量模型并行归为一类 $\to$ **传输激活值\***（transfer activations\*）。
- **核心结论**（图中红色加粗强调）：**最优并行策略取决于具体的模型结构与底层硬件机器特性**（The best strategy depends on the model and underlying machine）。当参数量 $C_{\text{out}} \cdot C_{\text{in}}$ 远小于激活量 $B \cdot C$ 时，数据并行通信更少；反之当权重矩阵远大于激活张量时，张量模型并行更具优势。
- *页脚注释：`*intermediate results`（激活值即网络层间的中间结果）。*

## 四、实例分析：卷积神经网络（CNN）的混合并行（Slides 14–18）

### Slide 14 · 实例：卷积神经网络的典型视觉应用

![Slide 14：卷积神经网络在六大经典计算机视觉任务中的应用示例](/assets/slides/23_dl_model_pipeline/slide-14.jpg)

课程以**卷积神经网络**（Convolutional Neural Networks，CNN）作为第一个真实案例来验证上述通信代价理论。本页以六宫格展示了 CNN 在计算机视觉领域的六大代表性任务：

- **上排**：
  - **图像分类**（Classification）：对输入图像输出 Top-5 类别概率条形图（如图中的螨虫、集装箱船、摩托车、豹子、汽车格栅、蘑菇、樱桃与马达加斯加狐猴）。
  - **图像检索**（Retrieval）：按视觉语义相似度检索同类图像（花朵、大象、军舰、南瓜灯与犬类）。
  - **目标检测**（Detection）：在图像中精确定位多个物体的边界框并标注类别与置信度（汽车、行人、马、狗、猫、公交车与帆船）。
- **下排**：
  - **语义分割**（Segmentation）：对街景图像执行像素级的类别标注（天空、建筑、树木、行人、道路）。
  - **自动驾驶感知**（Self-Driving）：车载前视视角实时识别道路前方的车辆与行人。
  - **图像合成与风格迁移**（Synthesis）：将梵高《星月夜》的艺术纹理迁移并合成至现实街景建筑照片上。

### Slide 15 · 卷积运算原理与 Sobel 滤波器数值示例

![Slide 15：二维卷积运算滑动窗口与 Sobel Gx 滤波器点积计算示例](/assets/slides/23_dl_model_pipeline/slide-15.jpg)

- **核心定义**：将滤波器（卷积核）与输入图像做卷积——在图像的空间维度上滑动滤波器窗口并计算局部点积（Convolve the filter with the image: slide over the image spatially and compute dot products）。
- **图示数值详解**：
  - 左侧为 $8 \times 8$ 输入图像像素网格，左上角绿色 $3 \times 3$ 窗口以红框标出的**源像素**（Source pixel，值为 `6`）为中心，窗口内 $3 \times 3$ 像素矩阵为 $\begin{bmatrix} 3 & 0 & 1 \\ 2 & 6 & 2 \\ 2 & 4 & 1 \end{bmatrix}$。
  - 中间为 $3 \times 3$ **卷积滤波器（Sobel Gx 边缘检测核）**：
    $$\begin{bmatrix} -1 & 0 & 1 \\ -2 & 0 & 2 \\ -1 & 0 & 1 \end{bmatrix}$$
  - 逐元素相乘并求和，得到右侧输出特征图对应位置的**目标像素**（Destination pixel）值为 `-3`：
    $$(-1 \times 3) + (0 \times 0) + (1 \times 1) + (-2 \times 2) + (0 \times 6) + (2 \times 2) + (-1 \times 2) + (0 \times 4) + (1 \times 1) = -3$$

### Slide 16 · 卷积神经网络（CNN）的层次特征结构

![Slide 16：CNN 从低层到高层逐级提取特征的结构及 VGG-16 卷积核可视化](/assets/slides/23_dl_model_pipeline/slide-16.jpg)

- **网络结构定义**：CNN 由一系列**卷积层**串联构成，并在其间穿插**池化层**（pooling）、**归一化层**（normalization）以及**非线性激活函数**（activation functions）。
- **图示解析**（自左向右的特征抽象流水线）：
  1. 输入原始犬类照片 $\to$ **低层特征**（Low-level features，对应下方 `VGG-16 Conv1_1` 的 $8 \times 8$ 可视化网格，主要响应边缘、线条与基础色块）；
  2. $\to$ **中层特征**（Mid-level features，对应 `VGG-16 Conv3_2`，开始捕捉重复纹理、斑点与几何图案）；
  3. $\to$ **高层特征**（High-level features，对应 `VGG-16 Conv5_3`，提取出语义丰富的局部物体结构）；
  4. $\to$ **线性可分分类器**（Linearly separable classifier，即网络末端的全连接层），完成最终分类判别。
- *文献来源：`[Zeiler and Fergus 2013]`。*

### Slide 17 · 并行化卷积神经网络：卷积层与全连接层的特征分化

![Slide 17：CNN 卷积层与全连接层在计算量、参数量、激活规模上的鲜明对比及对应并行策略](/assets/slides/23_dl_model_pipeline/slide-17.jpg)

分析经典 CNN（如 AlexNet、VGG）的计算与存储画像，会发现两类网络层呈现截然相反的资源特征：

| 网络层类型 | 计算量占比 | 参数量占比 | 中间激活张量规模 | 对应最优并行策略（右侧标注） |
| :--- | :---: | :---: | :---: | :---: |
| **卷积层**（Convolutional layers） | 90%–95% | ~5% | 非常庞大（Very large intermediate activations） | **数据并行**（Data parallelism） |
| **全连接层**（Fully-connected layers） | 5%–10% | ~95% | 较小（Small intermediate activations） | **张量模型并行**（Tensor model parallelism） |

- **课堂讨论问题**（底部红色加粗）：**讨论：应当如何并行化卷积神经网络？**（Discussion: how to parallelize CNNs?）
- 结合 Slide 13 的通信量对比公式即可得出直接答案：卷积层参数极少而激活极大，用数据并行同步极小的梯度最划算；全连接层参数极其庞大而激活很小，改用张量模型并行传输紧凑激活可大幅降低通信开销。

### Slide 18 · 并行化卷积神经网络：数据并行与张量模型并行混合方案

![Slide 18：CNN 混合并行架构图——卷积层采用数据并行，全连接层采用张量模型并行](/assets/slides/23_dl_model_pipeline/slide-18.jpg)

本页给出了经典的 CNN 混合并行方案（源自 Alex Krizhevsky 2014 年论文 *One Weird Trick for Parallelizing Convolutional Neural Networks*）：

- **对卷积层采用数据并行**（Data parallelism for convolutional layers）
- **对全连接层采用张量模型并行**（Tensor model parallelism for fully-connected layers）
- **架构图详解**：
  - **下半部分——卷积层区域**（Convolutional，覆盖 `Worker 1` $\dots$ `Worker K`）：**数据并行**——每个工作节点在不同的数据批次上训练完全相同的卷积层（each worker trains the same convolutional layers on a different data batch）。
  - **上半部分——全连接层区域**（Fully-connected）：**模型并行**——所有工作节点在同一批次上协同训练被切分的全连接层权重；工作节点在网络带宽允许的频率下尽可能频繁地交换中间激活（all workers train on same batch; workers communicate as frequently as network allows），图中交叉连线直观展现了全连接层跨节点的激活通信路径。

## 五、流水线模型并行与三大并行范式总结（Slides 19–25）

### Slide 19 · 如何并行化深度神经网络训练？四大范式总览

![Slide 19：深度神经网络训练并行化的四大范式列表，高亮引出流水线模型并行](/assets/slides/23_dl_model_pipeline/slide-19.jpg)

回到本讲的核心主线：**如何并行化深度神经网络（DNN）训练？**（How to parallelize DNN Training?）目前已涵盖并即将展开的四大核心范式包括：

1. **数据并行**（Data parallelism）
2. **模型并行**（Model parallelism）
3. **张量模型并行**（Tensor model parallelism）
4. **流水线模型并行**（Pipeline model parallelism）——图中以橙色加粗高亮，作为本节重点展开。

### Slide 20 · 朴素模型并行的核心缺陷：设备利用率低下

![Slide 20：4 个 Worker 顺序执行朴素模型并行的时间线图，展示严重的设备空闲问题](/assets/slides/23_dl_model_pipeline/slide-20.jpg)

在引入流水线并行之前，先审视朴素层间模型并行所面临的严重性能缺陷：

- **计算资源利用率不足**（Under-utilization of compute resources）
- **由于资源利用率低导致整体训练吞吐量低下**（Low overall throughput due to resource utilization）
- **图示解析**：
  - **左侧计算图**：网络被顺序划分为 4 个算子阶段 `op1`、`op2`、`op3`、`op4`，分别部署在 `Worker 1` 至 `Worker 4`。蓝色块代表前向传播（自上而下依次传递至底部的 `loss` 损失计算），绿色块代表反向传播（自下而上依次回传梯度），水平箭头表示各 Worker 本地保存前向激活供反向阶段复用。
  - **右侧执行时间线**（横轴为 `Time`，图例：蓝色为 `Forward Pass` 前向传播，绿色为 `Backward Pass` 反向传播，斜线填充为 `Idle` 空闲等待）：
    - 处理第 `1` 个批次时，前向阶段每张卡各占 1 个时间片（`Worker 1` $\to$ `Worker 2` $\to$ `Worker 3` $\to$ `Worker 4`），反向阶段每张卡各占 2 个时间片（`Worker 4` $\to$ `Worker 3` $\to$ `Worker 2` $\to$ `Worker 1`）；直到第 `1` 个批次完全结束，第 `2` 个批次才能在 `Worker 1` 上启动。
    - 由此可见，在任意时刻 4 个 Worker 中仅有 **1 个**在工作，其余 **3 个**完全处于斜线标示的空闲状态，硬件利用率仅有 25%（推广至 $p$ 卡仅为 $1 / p$）。

### Slide 21 · 流水线模型并行（Pipeline Model Parallelism）与微批次调度

![Slide 21：朴素模型并行与微批次流水线模型并行时间线对比图](/assets/slides/23_dl_model_pipeline/slide-21.jpg)

为了填补朴素模型并行中巨大的空闲间隙，**流水线模型并行**（Pipeline Model Parallelism）引入了微批次流水线调度思想：

- **小批次（Mini-batch）**：单次参数更新迭代中所处理的训练样本总数（the number of samples processed in each iteration）。
- **微批次切分**：将一个 Mini-batch 进一步划分为多个更小的**微批次**（Divide a mini-batch into multiple **micro-batches**）。
- **流水线重叠计算**：跨越多个微批次，以流水线方式重叠执行前向与反向传播计算（Pipeline the forward and backward computations across micro-batches）。
- **右侧上下时间线对比**：
  - **上方（Model Parallelism）**：未切分微批次时的朴素模型并行，大量斜线区域代表 `Idle` 空闲时间。
  - **下方（Pipeline Model Parallelism）**：将第 1 个 Mini-batch 划分为 `1`、`2`、`3`、`4` 共 4 个微批次依次注入流水线。
    - 顶部弧线标注：**所有输入微批次均使用上一次冲刷后的同一版本权重**（All inputs use weights from last flush），从而确保同步随机梯度下降的数学等价性；
    - 末端竖线标注：**流水线冲刷：累加梯度**（Pipeline flush: add gradients），待微批次 `1–4` 的反向传播全部回传至 `Worker 1` 并汇总更新权重后，才启动下一 Mini-batch 的微批次 `5`、`6`；
    - 通过微批次级流水线重叠，4 个 Worker 在前向与反向阶段均能并发忙碌，斜线空闲气泡被大幅压缩。

### Slide 22 · 流水线模型并行：设备利用率与气泡率公式推导（GPipe）

![Slide 22：GPipe 流水线调度中 4 设备 8 微批次的时间线划分与气泡率公式推导](/assets/slides/23_dl_model_pipeline/slide-22.jpg)

本页基于 Google 的经典工作 **GPipe**，对流水线模型并行的设备利用率与气泡开销进行严格的量化建模：

- **符号定义**：
  - $m$：一个 Mini-batch 中划分出的微批次数量（micro-batches in a mini-batch，图示中第 1 个 Mini-batch 包含微批次 `1`–`8`，第 2 个 Mini-batch 包含 `9`–`16`，即 $m = 8$）；
  - $p$：流水线阶段数（number of pipeline stages，图示中左侧大括号括出 `Device 1` 至 `Device 4`，即 $p = 4$）；
  - $t_f / t_b$：所有阶段处理单个微批次的前向传播时间 / 反向传播时间（All stages take $t_f / t_b$ to process a forward (backward) micro-batch）。
- **时间线三段划分**（以 `Device 1` 在一个 `Pipeline flush` 周期内的工作时间为基准，上方三组大括号标注）：
  1. 有效前向计算耗时：$m \cdot t_f$（连续处理 $m$ 个蓝色前向微批次）；
  2. 空闲气泡耗时（灰色 `Devices idle` 区域）：$(p - 1) \cdot (t_f + t_b)$（等待后续 $p - 1$ 个阶段完成前向以及回传反向梯度）；
  3. 有效反向计算耗时：$m \cdot t_b$（连续处理 $m$ 个绿色反向微批次）。
- **幻灯片给出的气泡率公式**：

$$\text{BubbleFraction} = \frac{(p - 1) \cdot (t_f + t_b)}{m \cdot t_f + m \cdot t_b} = \frac{p - 1}{m}$$

> **严谨注记**：幻灯片此处将气泡率定义为“气泡时间与有效计算时间之比” $\frac{p - 1}{m}$；若以整个迭代周期总时间 $(m + p - 1)(t_f + t_b)$ 为分母，则精确的气泡时间占比为 $\frac{p - 1}{m + p - 1}$，对应的设备有效利用率为 $\frac{m}{m + p - 1}$。当 $m \gg p$ 时，两者渐近一致。

- *参考文献：`GPipe: Efficient Training of Giant Neural Networks using Pipeline Parallelism`。*

### Slide 23 · 提升流水线并行效率的手段与权衡约束

![Slide 23：通过增大微批次数 m 或减小流水线深度 p 降低气泡率及其各自副作用](/assets/slides/23_dl_model_pipeline/slide-23.jpg)

根据公式 $\text{BubbleFraction} = \frac{p - 1}{m}$，提升流水线并行效率本质上只有两个调节旋钮，但二者均伴随显著的算法或硬件制约：

- **调节变量 $m$：单个 Mini-batch 中的微批次数量**，满足关系式：
  $$m = \frac{\text{minibatch}}{\text{microbatch}}$$
  - **优化手段**：增大 Mini-batch 尺寸，或减小 Micro-batch 尺寸（Increase mini-batch size or reduce micro-batch size）。
  - **注意事项（Caveat）**：过大的 Mini-batch 尺寸可能导致模型收敛精度下降（large mini-batch sizes can lead to accuracy loss）；过小的 Micro-batch 尺寸则会导致单次算子计算规模不足，降低单卡 GPU 算力利用率（small micro-batch sizes reduce GPU utilization）。
- **调节变量 $p$：流水线阶段数**（number of pipeline stages）
  - **优化手段**：减小流水线深度（Decrease pipeline depth）。
  - **注意事项（Caveat）**：这会直接增大每个阶段所承载的模型规模（increase stage size），进而可能再次逼近或超出单卡显存容量上限。

> **工程延伸注记**：在 GPipe 调度中，第一阶段需在显存中同时暂存全部 $m$ 个微批次的激活值（激活显存为 $O(m)$）。为解决这一问题，后续系统（如 PipeDream-Flush / Megatron-LM）广泛引入了 **1F1B 交错调度**（将峰值在途激活显存降至 $O(p)$）以及**激活重计算**（Activation Recomputation / Gradient Checkpointing，以约 33% 额外前向计算换取显存大幅压缩）。

- *参考文献：`GPipe: Efficient Training of Giant Neural Networks using Pipeline Parallelism`。*

### Slide 24 · 总结：数据并行、模型并行与流水线并行的优缺点对比

![Slide 24：数据并行、模型并行与流水线并行的原理缩略图及优缺点对比汇总表](/assets/slides/23_dl_model_pipeline/slide-24.jpg)

本页顶部并列回顾了三种并行范式的核心示意图（左：数据并行多卡复制与梯度聚合；中：模型并行子图切分与中间结果传递；右：GPipe 流水线并行中的 $F_{i,j}$、Bubble、$B_{i,j}$ 与末尾 Update 冲刷），并在下方通过表格全面对比了三者的优势（Pros）与局限（Cons）：

| 维度 | 数据并行（Data Parallelism） | 模型并行（Model Parallelism） | 流水线并行（Pipeline Parallelism） |
| :--- | :--- | :--- | :--- |
| **优势（Pros）** | $\checkmark$ 具备大规模并行扩展能力（Massively parallelizable）<br>$\checkmark$ 前向与反向传播过程中无需通信（Require no communication during forward/backward） | $\checkmark$ 支持训练超大型模型（Support training large models）<br>$\checkmark$ 对参数量庞大的模型十分高效（Efficient for models with large numbers of parameters） | $\checkmark$ 支持大批量训练（Support large-batch training）<br>$\checkmark$ 对深度极深的模型非常高效（Efficient for deep models） |
| **局限（Cons）** | $\diamond$ 无法处理单张 GPU 显存装不下的模型（Do not work for models that cannot fit on a GPU）<br>$\diamond$ 面对超大参数量模型时梯度同步难以扩展（Do not scale for models with large numbers of parameters） | $\diamond$ 可并行度受限，难以单独扩展到大量 GPU（Limited parallelizability; cannot scale to large numbers of GPUs）<br>$\diamond$ 前向与反向传播中均需传输中间结果（Need to transfer intermediate results in forward/backward） | $\diamond$ 硬件利用率受限：前向与反向传播之间存在流水线气泡（Limited utilization: bubbles in forward/backward） |

### Slide 25 · 总结：训练超大规模模型必须融合多种并行技术

![Slide 25：覆盖在对比表之上的核心结论横幅——训练大模型必须组合数据、模型与流水线并行](/assets/slides/23_dl_model_pipeline/slide-25.jpg)

本页为 Slide 24 的动画推进页，在保留完整优缺点对比表的基础上，以醒目的橙色大字在页面中央叠加呈现了本讲承上启下的核心论断：

> **训练大型模型需要综合结合数据并行、模型并行、流水线并行以及其他并行化技术。**
> （Training large models requires combining data/model/pipeline and other parallelization techniques）

正是因为没有任何一种单一维度能够同时兼顾“超大参数显存切分”“超深层数划分”“高通信效率”与“千卡级横向吞吐扩展”，工业界的大模型训练系统必然走向多维混合并行架构。

## 六、3D 混合并行与 Transformer 大模型并行实践（Slides 26–34）

### Slide 26 · 实例：DeepSpeed 中的 3D 并行与万亿参数扩展

![Slide 26：微软 DeepSpeed 3D 并行架构拓扑图与 800 卡万亿参数线性扩展曲线](/assets/slides/23_dl_model_pipeline/slide-26.jpg)

微软研究院在 **DeepSpeed** 中系统性地落地了 **3D 并行**（3D parallelism），将三种正交并行维度嵌套组合：

- **左侧 3D 并行架构拓扑详解**（图示共展示了 $2 \times 4 \times 4 = 32$ 张 GPU 的组织方式）：
  1. **流水线模型并行**（顶部蓝色大括号，Pipeline Model Parallelism）：将 32 层神经网络沿深度均分为 4 个流水线阶段——`Pipeline Stage 0`（Network Layers 0–7）、`Pipeline Stage 1`（Layers 8–15）、`Pipeline Stage 2`（Layers 16–23）与 `Pipeline Stage 3`（Layers 24–31），相邻阶段间通过点对点双向箭头传递微批次激活与梯度。
  2. **张量模型并行**（右侧绿色大括号，Tensor Model Parallelism）：在每一个流水线阶段内部，将单层算子进一步按 4 路张量并行切分为 `MP-0`（紫）、`MP-1`（绿）、`MP-2`（橙）、`MP-3`（蓝）四个分片，部署于节点内高速互连的 GPU 上。
  3. **数据并行**（左侧橙色大括号，Data Parallelism）：在最外层沿批次维度复制为 `Data Parallel Rank 0` 与 `Data Parallel Rank 1` 两组完整流水线，对应位置的同色分片之间借助 **ZeRO**（Zero Redundancy Optimizer，图中竖向双向箭头标注 `ZeRO`）实现高显存效率的梯度与优化器状态同步。
- **右下角扩展性实验图表——向万亿参数扩展**（Scaling to a Trillion Parameters）：
  - 横轴为 GPU 数量（Number of GPUs：`160`、`320`、`480`、`640`、`800`）；
  - 左纵轴为蓝色柱状图表示的模型参数规模（Model parameters，单位 B / 十亿）：随 GPU 数量从 160 增至 800，可训练模型规模从 **211B** $\to$ **429B** $\to$ **648B** $\to$ **866B** 线性攀升至 **1084B**（超过 1 万亿参数）；
  - 右纵轴为橙色折线表示的集群实测算力吞吐（Throughput，单位 PFLOPS）：在 160 卡至 800 卡区间内呈现近乎完美的线性扩展，在 800 张 GPU 上达到接近 **38 PFLOPS** 的持续吞吐。
- *资料来源：`https://www.microsoft.com/en-us/research/blog/deepspeed-extreme-scale-model-training-for-everyone/`。*

### Slide 27 · 实例：并行化 Transformer——编码器与解码器架构回顾

![Slide 27：Transformer 标准编码器-解码器架构图与法译英堆叠结构示意](/assets/slides/23_dl_model_pipeline/slide-27.jpg)

课程随后聚焦当今大语言模型的基石架构——**Transformer**，分析如何针对其内部结构设计极低通信开销的张量模型并行方案：

- **核心定义**：Transformer 是面向语言理解与序列建模、以注意力机制为核心的神经网络架构（Transformer: attention mechanism for language understanding）。
- **左侧经典结构图**（源自 Vaswani 等人论文）：
  - **编码器（Encoder，$N\times$ 堆叠）**：输入经 `Input Embedding` 与 `Positional Encoding`（位置编码）后，送入 `Multi-Head Attention` + `Add & Norm`（残差连接与层归一化）以及 `Feed Forward`（前馈网络）+ `Add & Norm`。
  - **解码器（Decoder，$N\times$ 堆叠）**：右移一位的目标输出经 `Output Embedding` 与 `Positional Encoding` 后，依次经过 `Masked Multi-Head Attention` + `Add & Norm`、接收编码器输出的交叉 `Multi-Head Attention` + `Add & Norm`、`Feed Forward` + `Add & Norm`，最后经 `Linear` 与 `Softmax` 输出词表概率分布（`Output Probabilities`）。
- **右侧端到端翻译示例**：法语句子 `INPUT: Je suis étudiant` 依次经过 6 层堆叠的绿色 `ENCODER`，其顶层语义表示输入全部 6 层堆叠的粉色 `DECODER`，最终解码输出英语译文 `OUTPUT: I am a student`。
- *参考文献：`Ashish Vaswani et. al. Attention is all you need.`。*

### Slide 28 · 单个 Transformer 层的内部结构

![Slide 28：Megatron-LM 中单个 Pre-LN Transformer 层的自注意力模块与全连接 MLP 模块拆解](/assets/slides/23_dl_model_pipeline/slide-28.jpg)

聚焦现代大规模语言模型（如 GPT / Megatron-LM）中重复堆叠 $\times L$ 次的**单个 Transformer 层**（A Single Transformer Layer），数据自底向上依次流经以下组件：

- **输入端**：词元嵌入、位置嵌入与 Dropout（`Input Embeddings (tokens, positions, ...) & Dropout`）。
- **绿色虚线框——自注意力层**（Self-Attention Layers）：
  - `Layer Norm` $\to$ `Attention` 块（内部包含 `Self Attention & Attention Dropout` 与输出 `Dropout`）$\to$ 残差相加 `Add`。
- **橙色虚线框——全连接层**（Fully-Connected Layers）：
  - `Layer Norm` $\to$ `MLP` 块（内部包含隐藏维度扩展线性层 `MLP H → 4H`、非线性激活 `GeLU`、维度收缩线性层 `MLP 4H → H` 与 `Dropout`）$\to$ 残差相加 `Add`。
- **输出端**：经过 $L$ 层堆叠后，接入顶部的输出头与损失函数层（`Output layer, Heads, and Loss`）。

由此可见，只要能够高效并行化**全连接层**（MLP）与**自注意力层**（Self-Attention）这两大计算主体，就能并行化整个 Transformer 架构。

### Slide 29 · 并行化 Transformer 中的全连接层（Megatron-LM MLP 切分）

![Slide 29：Megatron-LM 对 Transformer 双层 MLP 采用列切分接行切分的张量模型并行数据流图](/assets/slides/23_dl_model_pipeline/slide-29.jpg)

Transformer 的前馈全连接块（MLP）由两个连续线性层（权重矩阵 $A$ 和 $B$，顶部蓝色箭头标出 `Weights`）、中间的 GeLU 激活以及末端的 Dropout 组成：

$$Y = \text{GeLU}(X \times A), \qquad Z = \text{Dropout}(Y \times B)$$

NVIDIA 在 **Megatron-LM** 中为该双层 MLP 设计了极为精巧的“**输出切分 $\to$ 输出归约**”串联切分策略：

1. **左半模块 $Y = \text{GeLU}(XA)$——张量模型并行（输出切分）**（Tensor model parallelism: partition output）
   - 入口算子 $f$ 为**恒等层**（identity layer $\to$ Replicate $X$）：前向传播时直接将完整输入 $X$ 复制送往两张 GPU（反向传播时执行跨卡梯度 AllReduce）。
   - 将第一层权重矩阵 $A$ 按**列维度切分**（Partition on Col dim）为 $A = [A_1, A_2]$。
   - GPU 1 本地计算 $Y_1 = \text{GeLU}(X A_1)$，GPU 2 本地计算 $Y_2 = \text{GeLU}(X A_2)$，逻辑上构成列拼接输出 $Y = [Y_1, Y_2]$。
   - **关键数学性质**：由于 $\text{GeLU}(\cdot)$ 是逐元素（Elementwise）非线性函数，对分片结果各自施加 GeLU 与先拼接再施加 GeLU 完全等价，因此**无需在两层之间进行任何同步通信**！
2. **右半模块 $Z = \text{Dropout}(YB)$——张量模型并行（输出归约）**（Tensor model parallelism: reduce output）
   - 将第二层权重矩阵 $B$ 按**行维度切分**为 $B = \begin{bmatrix} B_1 \\ B_2 \end{bmatrix}$。
   - GPU 1 直接拿本地已有的 $Y_1$ 计算 $Z_1 = Y_1 B_1$，GPU 2 直接拿本地已有的 $Y_2$ 计算 $Z_2 = Y_2 B_2$。
   - 随后经**归约层**（reduction layer，绿色算子 $g$，前向执行 AllReduce 求和，反向为恒等操作）汇总得到完整结果 $Z = Z_1 + Z_2$，再执行 `Dropout` 输出最终的 $Z$。
- **右下角核心思考题（红色大字）：为什么要切换切分方式？（Why switch?）**
  - 答案在于**消除层间同步通信**：若两个线性层都采用“输出切分”，第一层结束后就必须先通过一次 AllGather 把 $[Y_1, Y_2]$ 拼回完整的 $Y$ 才能输入第二层；而将“列切分（输出切分）”与“行切分（输出归约）”首尾相接后，第一层天然产生的列分片 $Y_1, Y_2$ 恰好就是第二层所需的输入分片，使得整个双层 MLP 在**前向传播中仅需 1 次 AllReduce**（在 $g$ 处），在**反向传播中也仅需 1 次 AllReduce**（在 $f$ 处）。
- *参考文献：`Megatron-LM: Training Multi-Billion Parameter Language Models Using Model Parallelism.`。*

### Slide 30 · 自注意力机制（Self-Attention）核心公式与数值表示

![Slide 30：自注意力机制的缩放点积公式及词嵌入投影为 Q、K、V 向量的示意图](/assets/slides/23_dl_model_pipeline/slide-30.jpg)

进入 Transformer 的另一大核心模块——**自注意力机制**（Self-Attention）：

- **缩放点积注意力公式**（右上角）：

$$\text{Attention}(Q, K, V) = \text{softmax}\!\left(\frac{Q K^T}{\sqrt{d}}\right) V$$

- **语义定义**：将一个查询（query）与一组键值对（key-value pairs）映射为一个输出向量（Mapping a query and a set of key-value pairs to an output）。
- **下方图示解析**（以输入序列 `Thinking`、`Machines` 为例）：
  - **嵌入层**（Embedding）：两个词元分别编码为数值向量表示 $X_1$、$X_2$（右侧绿字标注 `Numerical Representation`）。
  - **线性投影计算关联关系**（左侧大括号标注 `Compute Relationships`）：将输入向量分别乘以三个可学习权重矩阵 $W^Q$（紫色）、$W^K$（橙色）、$W^V$（蓝色），生成对应的查询向量 **Queries**（$q_1, q_2$）、键向量 **Keys**（$k_1, k_2$）与值向量 **Values**（$v_1, v_2$），进而通过 $Q K^T / \sqrt{d}$ 度量词元间的相关性并加权聚合 $V$。
- *图片来源：`Slide credit: Jay Allamar`（即知名图解作者 Jay Alammar）。*

### Slide 31 · 多头自注意力（Multi-Head Self-Attention）的并行语义与收益

![Slide 31：多头自注意力的并行特性与双头同时捕捉不同句法语义依赖的可视化示例](/assets/slides/23_dl_model_pipeline/slide-31.jpg)

为进一步增强表达力与计算效率，Transformer 采用**多头自注意力**（Multi-Head Self-Attention）：

- **核心机制**：在输入投影与输出投影上使用多组不同的线性变换，并行化多个注意力子层（Parallelize attention layers with different linear transformations on input and output）。
- **核心收益**（绿色加粗高亮）：**更高的并行度，以及更低的计算开销**（Benefits: more parallelism, reduced computation cost）。
- **下方可视化图解**：以英语句子 `"The cat stuck out its tongue and licked its owner"`（猫伸出舌头舔了它的主人）为例，展示两个独立的注意力头（蓝色头与红色头）如何各司其职——当计算动词 `"licked"` 的上下文表示时，**蓝色注意力头**将高权重指向动作发出者 `"cat"`（主语），而**红色注意力头**则将高权重指向动作承受者 `"owner"`（宾语），多个头在并行计算的同时捕获了互补的句法与语义关系。

### Slide 32 · 多头自注意力的矩阵计算流程与复杂度分析

![Slide 32：8 头自注意力的独立线性投影、拼接与输出变换矩阵计算流程图](/assets/slides/23_dl_model_pipeline/slide-32.jpg)

本页展开展示了 8 头自注意力（头编号 $0, 1, \dots, 7$）的完整矩阵计算流程：

- **右上角要点提示**：**为何采用多头注意力？ $\to$ 降低矩阵乘法的计算复杂度！**（Why multi-head attention? $\to$ Reduce complexity of matrix multiply!）在总隐藏维度 $d_{\text{model}}$ 固定时，将单头大矩阵拆分为 $h$ 个维度为 $d_k = d_{\text{model}} / h$ 的小头并行计算，不仅保持了总参数与投影计算量可控，还赋予了极高的跨头并行度。
- **矩阵数据流图解**：
  - 绿色输入矩阵 $X$（包含 `Thinking`、`Machines` 两行嵌入向量）分别与 8 组独立的投影权重 $(W_0^Q, W_0^K, W_0^V)$、$(W_1^Q, W_1^K, W_1^V)$、$\dots$、$(W_7^Q, W_7^K, W_7^V)$ 相乘，生成各自对应的 $(Q_i, K_i, V_i)$；
  - 每个注意力头独立计算缩放点积注意力，产出 8 个输出矩阵 $Z_0, Z_1, \dots, Z_7$；
  - 将 $Z_0, \dots, Z_7$ 沿特征列维度拼接，再乘以统一的输出投影权重矩阵 $W^O$，得到最终多头注意力输出 $Z$。
- **底部核心公式**：

$$Z_i = A(Q_i, K_i, V_i) = \text{softmax}\!\left(\frac{Q_i K_i^T}{\sqrt{d}}\right) V_i$$

$$Z = \text{MultiHead}(Q, K, V) = \text{Concat}(Z_0, \dots, Z_7) W^O$$

### Slide 33 · 并行化 Transformer 中的自注意力层（Megatron-LM Attention 切分）

![Slide 33：Megatron-LM 按注意力头并行切分并衔接输出归约线性层的自注意力并行图](/assets/slides/23_dl_model_pipeline/slide-33.jpg)

利用多头自注意力天然的**头间完全独立性**，Megatron-LM 将与 MLP 完全同构的“列切分 $\to$ 行切分”范式无缝推广至自注意力层：

$$Y_i = A(Q_i, K_i, V_i) = \text{softmax}\!\left(\frac{Q_i K_i^T}{\sqrt{d}}\right) V_i$$

$$Z = \text{MultiHead}(Q, K, V) = \text{Concat}(Y_0, \dots, Y_h) W^O$$

- **左半模块 $Y = \text{Self-Attention}(X)$——跨注意力头并行化**（Parallelizing across attention heads）：
  - 输入 $X$ 经恒等层 $f$ 复制到各 GPU；
  - 将 $Q, K, V$ 的投影权重沿列维度按注意力头分组切分（图中标注 `split attention heads ->` $Q = [Q_1, Q_2]$、$K = [K_1, K_2]$、$V = [V_1, V_2]$）；
  - 每张 GPU 独立负责一部分完整的注意力头，从线性投影到 $Q_i K_i^T$ 矩阵乘（$\otimes$）、`Softmax`、`Dropout` 再乘以 $V_i$（$\otimes$），全程零跨卡通信，各自输出本地头拼接结果 $Y_1$ 与 $Y_2$。
- **右半模块 $Z = \text{Dropout}(YB)$——张量模型并行（输出归约）**（Tensor model parallelism: reduce output）：
  - 将输出投影矩阵 $W^O$（图中记作 $B$）按行维度切分为 $B = \begin{bmatrix} B_1 \\ B_2 \end{bmatrix}$，使其行划分与各卡本地持有的 $Y_1, Y_2$ 严格对齐；
  - GPU 1 计算 $Z_1 = Y_1 B_1$，GPU 2 计算 $Z_2 = Y_2 B_2$，随后经归约算子 $g$ 执行一次 **AllReduce** 求和并接 `Dropout`，输出完整张量 $Z$。
- **通信总账**：综合 Slide 29 与 Slide 33，每一个完整的 Transformer 层（1 个 Multi-Head Self-Attention + 1 个 MLP）在**前向传播中仅需 2 次 AllReduce**，在**反向传播中也仅需 2 次 AllReduce**，且完全无需同步参数梯度。
- *参考文献：`Megatron-LM: Training Multi-Billion Parameter Language Models Using Model Parallelism.`。*

### Slide 34 · 并行化 Transformer：结合数据与模型并行扩展至 512 张 GPU

![Slide 34：Megatron-LM 在 1 至 512 张 GPU 上的弱扩展效率柱状图](/assets/slides/23_dl_model_pipeline/slide-34.jpg)

最后，本页以 Megatron-LM 的大规模集群实测结果展示了结合数据并行与张量模型并行的卓越扩展性：

- **图表解读**：纵轴为**弱扩展效率**（Weak Scaling，0%–100%，随 GPU 数量成比例增大模型/批次规模时单卡有效算力的保持比例），横轴为 **GPU 数量**（Number of GPUs）：

| 并行配置（图例） | GPU 数量 | 弱扩展效率（Weak Scaling） |
| :--- | :---: | :---: |
| **纯模型并行**（Model Parallel，蓝色柱） | 1 | 100% |
| **纯模型并行**（Model Parallel，蓝色柱） | 2 | 95% |
| **纯模型并行**（Model Parallel，蓝色柱） | 4 | 82% |
| **纯模型并行**（Model Parallel，蓝色柱） | 8 | 77% |
| **模型并行 + 数据并行**（Model + Data Parallel，绿色柱） | 64 | 96% |
| **模型并行 + 数据并行**（Model + Data Parallel，绿色柱） | 128 | 83% |
| **模型并行 + 数据并行**（Model + Data Parallel，绿色柱） | 256 | 79% |
| **模型并行 + 数据并行**（Model + Data Parallel，绿色柱） | 512 | 74% |

- **核心结语**：**通过结合数据并行与模型并行，成功将 Transformer 训练扩展至 512 张 GPU**（Scale to 512 GPUs by combining data and model parallelism）。在节点内采用高带宽张量模型并行（最多 8 卡）、在节点间叠加数据并行（64 至 512 卡），系统在 512 卡规模下依然保持了 **74%** 的高弱扩展效率，为当代大语言模型预训练基础设施奠定了核心范式。
- *参考文献：`Megatron-LM: Training Multi-Billion Parameter Language Models Using Model Parallelism.`。*
