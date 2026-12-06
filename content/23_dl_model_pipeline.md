本讲（CMU 15-418 / 15-618 Fall 2026 Lecture 23，采用斯坦福大学 Zhihao Jia 教授关于“自动化机器学习加速方法”的课程讲义）深入探讨大规模深度学习训练中的**模型并行（Model Parallelism）**与**流水线并行（Pipeline Parallelism）**技术。继上一讲介绍数据并行之后，本讲从单卡显存容量瓶颈出发，系统阐述跨算子子图切分与设备放置、层内张量模型并行（Tensor Model Parallelism）的两种矩阵切分范式及其通信代价分析、卷积神经网络（CNN）的混合并行策略、流水线模型并行（GPipe 微批次调度与气泡率建模，并延伸至 PipeDream 1F1B 调度、权重暂存与激活重计算），以及面向大规模 Transformer 架构的 Megatron-LM 层内张量切分与 3D 混合并行系统。

## 1. 回顾：数据并行及其显存瓶颈（Slides 2–3）

在分布式深度神经网络训练中，**数据并行（Data Parallelism）**是最基础、最通用的并行化策略。其核心优化目标是执行小批量随机梯度下降（Mini-Batch SGD）参数更新：

$$
w_i := w_i - \gamma \nabla L(w_i) = w_i - \frac{\gamma}{n} \sum_{j=1}^{n} \nabla L_j(w_i)
$$

其中 $w_i$ 为第 $i$ 步迭代的模型参数，$\gamma$ 为学习率，$n$ 为参与训练的设备（或样本批次）数量，$L_j(w_i)$ 为第 $j$ 份数据分片上的损失函数。数据并行的完整执行流程包含三个步骤：

1. **划分训练数据（Partition training data into batches）**：将当前迭代的训练批次均分到 $\text{GPU}_1, \text{GPU}_2, \dots, \text{GPU}_N$。
2. **本地前向与反向计算（Compute gradients on each GPU）**：每张 GPU 独立持有完整模型副本，在各自的数据分片上执行前向传播与反向传播，计算局部梯度 $\nabla L_j(w_i)$。
3. **跨卡梯度聚合（Aggregate gradients across GPUs）**：通过集合通信（如 AllReduce 或参数服务器）聚合所有 GPU 的梯度，再同步更新模型参数。

### 数据并行的核心局限

尽管数据并行在计算上高度可扩展，但它存在一个根本性的内存制约：
- **每张 GPU 必须保存完整模型的一份副本（Replica）**（包括全部参数、梯度以及优化器状态）。
- **无法训练超出单卡设备显存（GPU Device Memory）容量的大型模型**。当神经网络参数量达到数十亿乃至数千亿级别时，仅靠数据并行已无法完成模型装载与训练，必须引入模型并行技术。

---

## 2. 模型并行与设备放置挑战（Slides 4–7）

### 2.1 模型并行的基本思想

**模型并行（Model Parallelism）**通过**将一个完整的计算图（模型）切分为多个子图（Subgraphs），并将不同子图分配到不同设备（如 GPU 1、GPU 2）上执行**来突破单卡显存限制。

![模型并行核心机制：将神经网络计算图划分为多个子图并分配至不同 GPU（如 GPU 1 与 GPU 2），设备间仅在前向/反向边界传输中间激活值与激活梯度，无需同步参数梯度](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s04.png)

如图（Slide 4）所示，模型并行与数据并行在通信语义上存在本质差异：
- **数学等价性**：参数更新公式仍严格等价于标准 SGD：
  $$
  w_i := w_i - \gamma \nabla L(w_i) = w_i - \frac{\gamma}{n} \sum_{j=1}^{n} \nabla L_j(w_i)
  $$
- **设备间传输中间结果（Transfer intermediate results between devices）**：前向传播时，GPU 1 将其子图输出的中间激活张量传输给 GPU 2；反向传播时，GPU 2 将边界处对激活的梯度回传给 GPU 1。
- **无需同步参数梯度（No synchronization of gradients）**：由于不同子图的参数互不相交，每张 GPU 仅更新自身所负责子图的权重，不存在跨设备的参数梯度归约开销。

### 2.2 设备放置的复杂性与强化学习自动优化

在实际系统中，**为模型并行确定最优的设备放置方案（Device Placement）极具挑战性**（Slide 5）。无论是将循环神经网络（RNN，如多层 LSTM）还是将卷积神经网络（CNN）划分到 4 张 GPU 上，手工规划都必须同时权衡各子图的计算负载均衡、显存占用上限以及跨卡通信边（Cut Edges）的数据传输量，而深度网络计算图往往包含密集的跳跃连接、分支结构与时间步依赖。

为了解决手工切分难以泛化的问题，学术界提出了**利用机器学习优化机器学习系统的设备放置**（Slide 6），代表性工作为 Mirhoseini 等人提出的 **ColocRL**（*Device Placement Optimization with Reinforcement Learning*）：
- **闭环搜索架构**：由**强化学习智能体（RL Agent，采用 ColocRL 神经网络架构）**生成候选的**设备放置策略（Device Placement）**；
- **真实硬件评估反馈**：将该放置方案部署到**并行计算集群（Parallel Machine）**上实际运行，测得**运行时性能（Runtime Performance，如单步训练延迟）**作为奖励信号（Reward）回传给 RL Agent，迭代优化放置策略。

然而，纯粹按算子粒度切分模型往往难以充分利用大规模集群，因此在工程实践中需要进一步**结合数据并行与模型并行（Combine Data and Model Parallelism）**（Slide 7），并下沉到算子内部进行更精细的张量切分。

---

## 3. 张量模型并行与通信代价量化对比（Slides 8–13）

**张量模型并行（Tensor Model Parallelism，又称层内模型并行 Intra-Layer Model Parallelism）**不再仅在算子之间划分，而是**在单个网络层或单个算子内部切分参数张量与梯度张量**（Slide 8）。

以最基础的线性层（矩阵乘法）$y = W x$ 为例，设权重矩阵 $W \in \mathbb{R}^{C_{\text{out}} \times C_{\text{in}}}$，输入激活张量 $x \in \mathbb{R}^{C_{\text{in}} \times B}$（其中 $B$ 为批次大小 Batch Size，$C_{\text{in}}$ 为输入通道/特征维度，$C_{\text{out}}$ 为输出通道/特征维度），输出激活张量 $y \in \mathbb{R}^{C_{\text{out}} \times B}$。在 2 张 GPU 上存在两种核心切分模式：

1. **输出切分模式（Tensor Model Parallelism: Partition Output）**：
   - 沿输出维度 $C_{\text{out}}$ 将权重切分为 $W_1, W_2 \in \mathbb{R}^{(C_{\text{out}}/2) \times C_{\text{in}}}$，分别放置于 GPU 1 与 GPU 2。
   - **每张 GPU 持有完整的输入 $x$**，各自独立计算局部输出 $y_1 = W_1 x$ 与 $y_2 = W_2 x$，拼接后构成完整输出 $y = \begin{bmatrix} y_1 \\ y_2 \end{bmatrix}$。
2. **输出归约模式（Tensor Model Parallelism: Reduce Output）**：
   - 沿输入维度 $C_{\text{in}}$ 将权重切分为 $W_1, W_2 \in \mathbb{R}^{C_{\text{out}} \times (C_{\text{in}}/2)}$，同时将输入沿通道维切分为 $x_1, x_2 \in \mathbb{R}^{(C_{\text{in}}/2) \times B}$。
   - GPU 1 计算部分和 $y_1 = W_1 x_1$，GPU 2 计算部分和 $y_2 = W_2 x_2$，随后通过跨卡加法归约得到完整输出：
     $$
     y = y_1 + y_2
     $$

### 3.1 三种并行策略的通信量逐阶段推导（Slides 9–12）

为了精准评估不同并行策略的性能边界，课程对线性层 $y = W x$ 在 2 张 GPU 上分别计算了前向传播（Forward Processing）、反向传播（Backward Propagation）与梯度同步（Gradients Sync）三个阶段的通信量：

#### 方案 A：数据并行（Data Parallelism，Slide 9）
- **张量分布**：GPU 1 与 GPU 2 均保存完整权重 $W \in \mathbb{R}^{C_{\text{out}} \times C_{\text{in}}}$；输入沿批次维切分为 $x_1, x_2 \in \mathbb{R}^{C_{\text{in}} \times (B/2)}$，输出对应为 $y_1, y_2 \in \mathbb{R}^{C_{\text{out}} \times (B/2)}$。
- **通信代价**：
  - **前向传播**：$0$（两卡独立计算 $y_1 = W x_1$ 与 $y_2 = W x_2$）。
  - **反向传播**：$0$（两卡独立计算各自的输入梯度与局部权重梯度）。
  - **梯度同步**：$2 \cdot C_{\text{out}} \cdot C_{\text{in}}$（两张 GPU 对大小为 $C_{\text{out}} \cdot C_{\text{in}}$ 的权重梯度执行 AllReduce 双向交换）。

#### 方案 B：张量模型并行——输出切分（Partition Output，Slides 10–11）
- **前提假设**：假设前一层采用数据并行（或批次切分），因此开始时每张 GPU 仅持有部分输入（大小为 $\frac{B}{2} \cdot C_{\text{in}}$）。
- **前向传播（Slide 10）**：为了使两张 GPU 均获得完整输入 $x \in \mathbb{R}^{C_{\text{in}} \times B}$，需要通过通信汇聚（AllGather）输入分片，总通信量为 $B \cdot C_{\text{in}}$（每卡发送其 $\frac{B}{2} C_{\text{in}}$ 分片给对方）。
- **反向传播（Slide 11）**：
  - 已知来自下一层的输出梯度分片 $\frac{\partial L}{\partial y_1}$ 与 $\frac{\partial L}{\partial y_2}$，两张 GPU 各自在本地直接计算权重分片梯度（无需跨卡同步）：
    $$
    \frac{\partial L}{\partial W_1} = \frac{\partial L}{\partial y_1} X^T, \qquad \frac{\partial L}{\partial W_2} = \frac{\partial L}{\partial y_2} X^T
    $$
  - 对于输入梯度 $\frac{\partial L}{\partial x}$，由于 $x$ 同时输入到了 $W_1$ 与 $W_2$，根据链式法则，完整的输入梯度必须对两张 GPU 产生的局部输入梯度求和：
    $$
    \frac{\partial L}{\partial x} = \frac{\partial L}{\partial x_1} + \frac{\partial L}{\partial x_2} = W_1^T \frac{\partial L}{\partial y_1} + W_2^T \frac{\partial L}{\partial y_2}
    $$
    将该输入梯度归约并回传至各卡的局部输入分片（ReduceScatter），通信量为 $B \cdot C_{\text{in}}$。
- **梯度同步**：$0$（权重 $W_1, W_2$ 互不重叠，无参数梯度同步）。

#### 方案 C：张量模型并行——输出归约（Reduce Output，Slide 12）
- **张量分布**：GPU 1 持有 $W_1, x_1$，GPU 2 持有 $W_2, x_2$（按 $C_{\text{in}}$ 切分）。
- **前向传播**：GPU 1 计算 $y_1 = W_1 x_1$，GPU 2 计算 $y_2 = W_2 x_2$，随后必须对 $y_1$ 与 $y_2$ 执行 **AllReduce** 以得到完整输出 $y = y_1 + y_2$，通信量为 $2 \cdot B \cdot C_{\text{out}}$。
- **反向传播**：由于前向的 AllReduce 使得两张 GPU 在进入反向传播时均已持有完整的输出梯度 $\frac{\partial L}{\partial y}$，两张 GPU 可以完全独立地计算局部输入梯度 $\frac{\partial L}{\partial x_k} = W_k^T \frac{\partial L}{\partial y}$ 与局部权重梯度 $\frac{\partial L}{\partial W_k} = \frac{\partial L}{\partial y} x_k^T$，通信量为 $0$。
- **梯度同步**：$0$。

### 3.2 通信复杂度横向对比（Slide 13）

| 并行策略 | 前向传播通信量 | 反向传播通信量 | 梯度同步通信量 | 核心通信对象与量级 |
| :--- | :---: | :---: | :---: | :--- |
| **数据并行（DP）** | $0$ | $0$ | $2 \cdot C_{\text{out}} \cdot C_{\text{in}}$ | 同步参数梯度：$O(C_{\text{out}} \cdot C_{\text{in}})$ |
| **张量并行（输出切分）** | $B \cdot C_{\text{in}}$ | $B \cdot C_{\text{in}}$ | $0$ | 传输中间激活/梯度：$O(B \cdot C_{\text{in}})$ |
| **张量并行（输出归约）** | $2 \cdot B \cdot C_{\text{out}}$ | $0$ | $0$ | 传输中间激活：$O(B \cdot C_{\text{out}})$ |

**核心结论（Slide 13）**：不存在放之四海而皆准的单一并行策略，**最优并行策略同时取决于具体网络层的参数/激活维度（模型结构）以及底层硬件的互连拓扑与带宽特性**。当参数量 $C_{\text{out}} C_{\text{in}}$ 远小于激活量 $B C$ 时，数据并行占优；当参数量远大于激活量时，张量模型并行能够大幅削减通信开销。

---

## 4. 实例分析：卷积神经网络（CNN）的混合并行（Slides 14–18）

卷积神经网络（CNN）广泛应用于图像分类（Classification）、图像检索（Retrieval）、目标检测（Detection）、语义分割（Segmentation）、自动驾驶（Self-Driving）与风格迁移合成（Synthesis）等视觉任务（Slide 14）。

![卷积神经网络的典型视觉应用场景：图像分类、检索、目标检测、语义分割、自动驾驶感知与图像风格合成](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s14.png)

卷积运算（Convolution）的核心是将滤波器（Filter）在图像空间维度上滑动并计算局部点积（Slide 15）；一个典型的 CNN 由一系列卷积层交错配合池化（Pooling）、归一化（Normalization）与非线性激活函数构成，末端通常连接若干全连接层（Fully-Connected Layers，[Zeiler & Fergus 2013]，Slide 16）。

### CNN 两类网络层的特征分化与并行策略（Slides 17–18）

| 网络层类型 | 计算量占比 | 参数量占比 | 中间激活张量规模 | 最优并行策略 |
| :--- | :---: | :---: | :---: | :--- |
| **卷积层（Convolutional Layers）** | **90%–95%** | **~5%** | **极大**（高分辨率多通道特征图） | **数据并行（Data Parallelism）** |
| **全连接层（Fully-Connected Layers）** | **5%–10%** | **~95%** | **极小**（紧凑特征向量） | **张量模型并行（Tensor Model Parallelism）** |

基于第 3 节的通信量模型，CNN 的最优混合并行方案一目了然（Slide 18，即经典“One Weird Trick”混合并行思想）：
- **对卷积层采用数据并行**：由于卷积核参数极少（仅占 5%）而特征图激活极大，数据并行仅需同步体量极小的权重梯度，同时把 90%–95% 的计算高效地分布到所有 GPU 上。
- **对全连接层采用张量模型并行**：全连接层集中了约 95% 的参数量（若用数据并行将产生巨大的梯度 AllReduce 通信），而其中间激活向量体积很小，采用张量模型并行传输激活的通信代价远低于同步全连接层权重梯度。

---

## 5. 流水线模型并行（Pipeline Model Parallelism，Slides 19–25）

总结深度神经网络训练的并行维度（Slide 19），可分为四大类：
1. **数据并行（Data Parallelism）**
2. **广义模型并行（Model Parallelism）**
3. **张量模型并行（Tensor Model Parallelism，层内切分）**
4. **流水线模型并行（Pipeline Model Parallelism，层间流水）**

### 5.1 朴素模型并行的资源利用率危机（Slide 20）

若仅将深度网络的连续层（如 $\text{op}_1, \text{op}_2, \text{op}_3, \text{op}_4$）顺序切分到 4 个工作节点（Worker 1–4）上执行朴素模型并行：
- 前向传播时，Worker 1 执行 $\text{op}_1$ 后将激活传给 Worker 2，再依次流向 Worker 3、Worker 4 计算损失（loss）；
- 反向传播时，梯度从 Worker 4 依次回传至 Worker 3、Worker 2、Worker 1。

在任意时刻，**4 张 GPU 中仅有 1 张处于工作状态，其余 3 张完全空转**。这种严重的**计算资源利用率不足（Under-utilization of compute resources）**导致整体训练吞吐量极低。

### 5.2 微批次流水线并行与 GPipe 调度（Slide 21）

为了消除朴素模型并行中的大量空闲时段，**流水线模型并行（Pipeline Model Parallelism）**引入了微批次机制：
- **小批次（Mini-batch）**：单次参数更新迭代中所处理的全部训练样本数。
- **微批次切分（Micro-batching）**：将一个 Mini-batch 进一步划分为 $m$ 个更小的**微批次（Micro-batches）**。
- **流水线重叠执行**：以微批次为调度单位，跨阶段流水化重叠执行前向传播与反向传播计算。

![朴素模型并行与 GPipe 流水线模型并行执行时间线对比：将 Mini-batch 划分为 4 个微批次后，4 个 Worker 能够高度重叠地执行前向与反向计算，显著压缩空闲气泡（斜线区域），并在每次流水线冲刷（Pipeline Flush）边界累加梯度并统一更新权重](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s21.png)

如图（Slide 21）所示，在经典的 **GPipe**（*Efficient Training of Giant Neural Networks using Pipeline Parallelism*）调度模式下：
- 同一 Mini-batch 内的所有微批次均严格使用上一次流水线冲刷（Last Flush）后的同一份权重版本（保证与单卡大 Batch 同步 SGD 数学完全等价）；
- 当所有 $m$ 个微批次完成前向传播后，依次启动反向传播；
- 在流水线末端执行 **Pipeline Flush（流水线冲刷）**，将所有微批次的梯度累加并同步更新各阶段权重，随后再开启下一个 Mini-batch。

### 5.3 设备利用率与气泡率量化分析（Slides 22–23）

设：
- $m$：一个 Mini-batch 划分出的微批次数量（$m = \frac{\text{minibatch}}{\text{microbatch}}$）；
- $p$：流水线阶段数（即参与流水线并行的设备数）；
- $t_f$ 与 $t_b$：单个阶段处理一个微批次的前向传播时间与反向传播时间（假设各阶段负载均衡，时间相等）。

在 GPipe 调度中，对于任意单个阶段：
- 有效前向计算时间为 $m \cdot t_f$，有效反向计算时间为 $m \cdot t_b$，总有效计算时间为 $m(t_f + t_b)$；
- 由于流水线排空与填充（前向启动等待 $p - 1$ 个阶段，反向回传等待 $p - 1$ 个阶段），每个阶段承受的**总气泡空闲时间（Bubble Time）**为 $(p - 1)(t_f + t_b)$。

课程幻灯片（Slides 22–23）给出的气泡开销比（Bubble Overhead Ratio，气泡时间与有效计算时间之比）为：

$$
\text{BubbleFraction}_{\text{slide}} = \frac{(p - 1)(t_f + t_b)}{m \cdot t_f + m \cdot t_b} = \frac{p - 1}{m}
$$

> **注（工程定义区分）**：若以**总迭代时间** $(m + p - 1)(t_f + t_b)$ 为分母，则精确的**总时间气泡占比**为 $\frac{p - 1}{m + p - 1}$，对应的**设备有效利用率**为 $\frac{m}{m + p - 1}$。当微批次数量远大于流水线深度（$m \gg p$）时，两者均近似趋近于 $\frac{p - 1}{m}$。

#### 提升流水线并行效率的途径与约束（Slide 23）

要压低气泡率 $\frac{p - 1}{m}$，只有两个数学杠杆，但均伴随严苛的系统与算法折衷：
1. **增大微批次数量 $m = \frac{\text{minibatch}}{\text{microbatch}}$**：
   - **方法 1：增大 Mini-batch 尺寸** $\to$ **代价**：过大的 Mini-batch 可能导致模型泛化精度下降或收敛变慢（Large-batch training generalization gap）。
   - **方法 2：减小 Micro-batch 尺寸** $\to$ **代价**：过小的 Micro-batch 会导致单次矩阵乘法算术强度过低，无法打满 GPU SM 算力，降低单卡硬件利用率。
2. **减小流水线阶段数 $p$**：
   - **方法**：降低流水线深度 $\to$ **代价**：每个阶段需承载的模型层数与参数量随之增加，可能重新触及单卡显存容量上限。

### 5.4 课程延伸：PipeDream 1F1B 调度、权重暂存与激活重计算

为完整应对工业级大模型流水线训练中的显存与气泡瓶颈，除课件核心的 GPipe 外，现代分布式训练系统还广泛采用以下三项关键技术：

1. **1F1B（One-Forward-One-Backward）交错调度（PipeDream / PipeDream-Flush）**：
   - **GPipe 的显存痛点**：在 GPipe 中，所有 $m$ 个微批次的前向传播全部完成后才开始第一个微批次的反向传播，导致第 0 阶段必须同时在显存中缓存全部 $m$ 个微批次的中间激活值，激活显存随 $m$ 线性增长（$O(m)$）。
   - **同步 1F1B（PipeDream-Flush）**：一旦流水线填满（Warmup 阶段结束后），每个阶段立即进入稳态循环——**每完成 1 个微批次的前向计算，紧接着执行 1 个已完成前向的旧微批次的反向计算**，并立刻释放该旧微批次的激活显存。同步 1F1B 在保持与 GPipe 相同的气泡率（$\frac{p-1}{m+p-1}$）及严格同步 SGD 语义的前提下，将峰值在途微批次数量由 $m$ 骤降至 $p$，使峰值激活显存从 $O(m)$ 降至 $O(p)$。
2. **异步 PipeDream 的权重暂存（Weight Stashing）与版本陈旧性（Stale-Versioning）**：
   - 原始异步 **PipeDream** 彻底取消了流水线冲刷（Flush），使各阶段持续运行在 1F1B 稳态，几乎消除了所有流水线气泡。
   - **版本一致性问题**：在无冲刷模式下，微批次 $k$ 前向经过阶段 $s$ 时使用的是权重版本 $w^{(t)}$，但在其反向梯度回到阶段 $s$ 之前，阶段 $s$ 可能已根据更早微批次的梯度更新为 $w^{(t + \Delta)}$。若直接用新权重计算反向传播，将破坏链式法则的数学正确性导致训练发散。
   - **权重暂存（Weight Stashing）**：每个阶段 $s$ 必须为当前在途的每一个微批次暂存其前向传播时所使用的权重版本副本（阶段 $s$ 需暂存 $p - s$ 份权重），并在反向传播时严格读取对应版本。即便如此，参数更新仍存在**版本陈旧性（Stale Gradients / Weight Staleness）**——微批次梯度是基于数步之前的旧权重算出的，因此在大语言模型预训练中，工程界通常更偏好带周期性冲刷的**同步 1F1B** 或 **Interleaved 1F1B**。
3. **激活重计算（Activation Recomputation / Gradient Checkpointing）**：
   - 无论是 GPipe 还是 1F1B，即使微批次数受控，深层网络的中间激活张量依然占据海量显存。
   - 激活重计算在前向传播时仅保留各层（或每个 Transformer Block 边界）的输入检查点（Checkpoint），丢弃层内中间激活；当反向传播回退到该层时，基于检查点**重新执行一次前向计算**恢复所需激活。该策略以约 **33% 的额外前向计算开销**（总计算量从 $3\times$ 增至 $4\times$ 前向计算）为代价，将激活显存从线性于层数 $O(L)$ 压缩至亚线性甚至 $O(\sqrt{L})$，是 GPipe 与 Megatron-LM 能够训练超深模型的关键配套技术。

### 5.5 三大并行范式综合对比（Slides 24–25）

![数据并行、模型并行与流水线并行的优缺点总结：超大规模模型训练必须联合使用数据并行、模型并行、流水线并行及其他并行优化技术](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s25.png)

| 维度 | 数据并行（Data Parallelism） | 模型并行（Model Parallelism） | 流水线并行（Pipeline Parallelism） |
| :--- | :--- | :--- | :--- |
| **优势（Pros）** | 1. 极易大规模并行扩展（Massively parallelizable）<br>2. 前向与反向传播过程中无需跨卡通信 | 1. 支持训练超出单卡显存的超大模型<br>2. 对参数量巨大的网络层尤为高效 | 1. 天然契合大 Batch 训练<br>2. 对网络层数极深的模型（Deep Models）非常高效 |
| **劣势（Cons）** | 1. 无法处理单卡放不下的大模型<br>2. 面对超大参数量模型时梯度同步扩展性差 | 1. 可并行度受限，难以单独扩展到海量 GPU<br>2. 前向与反向传播均需传输中间结果 | 1. 存在前向与反向流水线气泡，限制硬件利用率 |

**核心总结（Slide 25）**：**训练超大规模模型必须综合运用数据并行、模型并行、流水线并行以及其他并行优化技术。**

---

## 6. 3D 混合并行与 Transformer 大模型并行实践（Slides 26–34）

### 6.1 DeepSpeed 中的 3D 并行架构（Slide 26）

微软研究院在 **DeepSpeed** 系统中提出了著名的 **3D 并行（3D Parallelism）**框架，将三种正交并行维度有机组合，以支撑数千亿至万亿参数模型的训练：
- **张量模型并行（Tensor Model Parallelism）**：在单机节点内部高速互连的 GPU 之间切分单层算子；
- **流水线模型并行（Pipeline Model Parallelism）**：沿网络深度将层切分到不同阶段（通常跨节点或跨组），通过微批次流水化传输激活；
- **数据并行（Data Parallelism）**：在集群最外层复制完整的“模型+流水线”并行组，提升全局训练批次与集群吞吐量。

### 6.2 Transformer 架构回顾（Slides 27–28）

**Transformer**（Vaswani 等人，*Attention Is All You Need*）是基于注意力机制（Attention Mechanism）构建的序列建模架构，包含编码器（Encoder）与解码器（Decoder）两大部分（Slide 27）。聚焦于**单个 Transformer 层（A Single Transformer Layer）**（Slide 28），其计算主体由两大核心子模块串联而成：
1. **自注意力层（Self-Attention Layers）**
2. **前馈全连接层（Fully-Connected / MLP Layers）**

### 6.3 并行化 Transformer 全连接层：Megatron-LM 切分方案（Slide 29）

在 Megatron-LM（*Training Multi-Billion Parameter Language Models Using Model Parallelism*）中，Transformer 的前馈全连接块（MLP）包含两个连续的线性变换与中间的逐元素 GeLU 激活以及末端的 Dropout：

$$
Y = \text{GeLU}(X \times A), \qquad Z = \text{Dropout}(Y \times B)
$$

Megatron-LM 采用了一种精妙的**“列切分 $\to$ 行切分”切换策略**：

1. **第一个线性层 $X \times A$：张量模型并行（输出切分 / 沿列维切分权重 $A$）**
   - 输入端接入恒等算子（Identity Layer，前向将输入 $X$ 复制/广播给所有卡，反向执行梯度归约）。
   - 将权重矩阵 $A$ 按**列维度（Partition on Col dim）**切分为 $A = [A_1, A_2]$。
   - GPU 1 计算 $Y_1 = \text{GeLU}(X A_1)$，GPU 2 计算 $Y_2 = \text{GeLU}(X A_2)$，逻辑输出为分块拼接 $Y = [Y_1, Y_2]$。
   - **关键性质**：由于 $\text{GeLU}(\cdot)$ 是**逐元素（Elementwise）非线性函数**，对分块结果各自施加 GeLU 与先拼接再施加 GeLU 严格等价：
     $$
     \text{GeLU}(X A) = \text{GeLU}([X A_1, X A_2]) = [\text{GeLU}(X A_1), \text{GeLU}(X A_2)] = [Y_1, Y_2]
     $$
     因此，**两层之间无需任何跨卡同步！**

2. **第二个线性层 $Y \times B$：张量模型并行（输出归约 / 沿行维切分权重 $B$）**
   - 将权重矩阵 $B$ 按**行维度**切分为 $B = \begin{bmatrix} B_1 \\ B_2 \end{bmatrix}$。
   - GPU 1 利用本地已有的 $Y_1$ 直接计算 $Z_1 = Y_1 B_1$；GPU 2 利用本地已有的 $Y_2$ 直接计算 $Z_2 = Y_2 B_2$。
   - 随后通过**归约层（Reduction Layer，AllReduce）**跨卡求和得到完整输出 $Z = Z_1 + Z_2$，再执行 Dropout。

**为什么要在两层之间切换切分方式（Why switch?）**？
- 若两层均使用输出切分，第一层结束后必须执行一次 AllGather 汇聚完整的 $Y$ 才能进入第二层；
- 通过将第一层的“输出切分（列切分）”与第二层的“输出归约（行切分）”无缝对接，第一层输出的列分片 $[Y_1, Y_2]$ **天然就是第二层所需的输入分片**，从而彻底省去了两层之间的同步通信，整个双层 MLP 在前向传播中**仅需 1 次 AllReduce**，在反向传播中也**仅需 1 次 AllReduce**。

### 6.4 自注意力机制与多头自注意力（Slides 30–32）

**自注意力（Self-Attention）**（Slide 30，图示源自 Jay Alammar）本质上是将一个查询向量（Query）和一组键值对（Key-Value Pairs）映射为输出向量，通过数值表示计算序列元素之间的关联关系：

$$
\text{Attention}(Q, K, V) = \text{softmax}\!\left(\frac{Q K^T}{\sqrt{d}}\right) V
$$

**多头自注意力（Multi-Head Self-Attention）**（Slides 31–32）通过多组独立的线性投影变换将输入映射到多个子空间并行计算注意力，最后将各头输出拼接并经输出投影矩阵 $W_o$ 映射回原维度：

$$
Z_i = A(Q_i, K_i, V_i) = \text{softmax}\!\left(\frac{Q_i K_i^T}{\sqrt{d}}\right) V_i
$$

$$
Z = \text{MultiHead}(Q, K, V) = \text{Concat}(Z_0, \dots, Z_7) W_o
$$

采用多头自注意力的核心收益在于：**提供更高的内在并行度**（多个注意力头彼此完全独立），并在相同总隐藏维度下**降低单个头内矩阵乘法的维度与复杂度**。

### 6.5 并行化 Transformer 自注意力层与 512 卡扩展（Slides 33–34）

Megatron-LM 利用多头自注意力天然的头间独立性，将与 MLP 完全同构的“列切分 $\to$ 行切分”范式应用于自注意力模块（Slide 33）：

$$
Y_i = A(Q_i, K_i, V_i) = \text{softmax}\!\left(\frac{Q_i K_i^T}{\sqrt{d}}\right) V_i, \qquad Z = \text{Concat}(Y_0, \dots, Y_h) W_o
$$

1. **按注意力头并行切分（Parallelizing across attention heads，列切分）**：
   - 将 $Q, K, V$ 的投影权重矩阵沿列维（即按注意力头分组）切分到各 GPU 上。每张 GPU 独立负责一部分完整的注意力头，从线性投影到 Scaled Dot-Product Attention 全程无跨卡通信，直接得到本地头输出分片（例如 GPU 1 算出前半数头，GPU 2 算出后半数头）。
2. **输出投影层 $W_o$ 采用输出归约（Tensor Model Parallelism: Reduce Output，行切分）**：
   - 将输出投影矩阵 $W_o$ 沿行维切分，使其与各卡本地持有的注意力头输出分片对齐。
   - 每张 GPU 执行局部矩阵乘后，通过一次 **AllReduce** 归约相加，即可得到最终的多头自注意力输出 $Z$。

综上所述，Megatron-LM 对每一个完整的 Transformer 层（1 个 Multi-Head Self-Attention + 1 个 MLP），在前向传播中总共仅需 **2 次 AllReduce**，在反向传播中也仅需 **2 次 AllReduce**。凭借极低的同步频次，并**结合数据并行与张量模型并行**，Megatron-LM 成功将数十亿参数的 Transformer 语言模型高效扩展至 **512 张 GPU**（Slide 34），奠定了现代大语言模型分布式训练系统的工程基石。
