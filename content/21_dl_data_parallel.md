本讲对应 CMU 15-418/15-618（Fall 2026）第 21 讲 **Parallel Deep Learning (Data Parallelism)**（共 88 页幻灯片，课件由斯坦福大学 Zhihao Jia 教授的“Automated Approaches to Accelerate Machine Learning”课程讲义整理改编，ZeRO 部分参考微软 Minjia Zhang 的 DeepSpeed 报告）。本讲系统剖析了深度神经网络（DNN）训练的计算图抽象与迭代流程、数据并行（Data Parallelism）的核心架构、参数服务器（Parameter Server）与四种去中心化 AllReduce 算法（Naïve / Ring / Tree / Butterfly）的通信量及延迟对比、大模型训练面临的显存墙瓶颈、零冗余优化器（ZeRO Stage 1/2/3）的逐阶段显存切分与通信权衡，以及同步训练、异步训练与 TensorFlow 备份工作节点（Backup Workers）机制。后续关于模型并行与流水线并行的内容参见 [第 23 讲：并行深度学习（模型并行与流水线并行）](../23_dl_model_pipeline/)。

## 一、课程引入与深度神经网络训练基础（Slides 01–08）

### Slide 01 · 课程标题：并行深度学习（数据并行）

![Slide 01：课程标题与授课信息](/assets/slides/21_dl_data_parallel/slide-01.jpg)

- **第 21 讲（Lecture 21）**：并行深度学习（数据并行）—— Parallel Deep Learning (Data Parallelism)
- **课程名称**：并行计算机体系结构与编程（Parallel Computer Architecture and Programming）
- **课程编号与学期**：CMU 15-418/15-618，2026 年秋季学期（Fall 2026）
- **讲义来源**：Automated Approaches to Accelerate Machine Learning（Zhihao Jia | Stanford University）

### Slide 02 · 回顾：深度神经网络的计算图表示

![Slide 02：深度神经网络的计算图抽象，标注张量与张量代数算子](/assets/slides/21_dl_data_parallel/slide-02.jpg)

- **深度神经网络定义**：由一组简单的、可训练的数学计算单元组合而成的集合，各单元协同工作以解决复杂任务（Collection of simple trainable mathematical units that work together to solve complicated tasks）。
- **计算图图示解析**（以类似 Inception 网络的深层有向无环图为例）：
  - **蓝色虚线框与箭头（图中的边）**：表示一个**张量**（A tensor），即 $n$ 维数组（$n$-dimensional array），在算子之间传递输入、特征图与中间激活值。
  - **绿色虚线框与箭头（图中的节点）**：表示一个**张量代数算子**（A tensor algebra operator），例如卷积（convolution）、矩阵乘法（matrix mul）等。
  - **左下角算子图例**：按颜色区分了卷积（Convolution，浅橙）、平均池化（AvgPool，浅蓝）、最大池化（MaxPool，浅绿）、张量拼接（Concat，粉红）、随机失活（Dropout，浅紫）、全连接层（Fully connected，洋红）与 Softmax 归一化（深红）。

### Slide 03 · 回顾：DNN 训练流程总览

![Slide 03：DNN 训练总览，包含特征提取、预测器、目标函数与梯度下降更新](/assets/slides/21_dl_data_parallel/slide-03.jpg)

- **前向预测流水线示意**（图示上方）：
  - 一张小狗叼着红球在草地上奔跑的输入图像送入蓝色虚线框内的网络，依次经过 **第 1 层特征提取器**（`layer1 extractor`）与 **第 2 层特征提取器**（`layer2 extractor`），最后送入 **预测器**（`predictor`）输出预测概率：

$$\hat{y}_i = \frac{1}{1 + \exp(-w^\top x_i)}$$

- **目标函数**（Objective）：

$$L(w) = \sum_{i=1}^{n} l(y_i, \hat{y}_i) + \lambda \|w\|^2$$

  - 图中箭头分别标注：$L(w)$ 为**损失函数**（Loss function），$y_i$ 为样本的**真实标签**（True label）。
- **训练更新**（Training）：

$$w \leftarrow w - \eta \nabla_w L(w)$$

  - 图中用红色椭圆圈出步长更新项 $\eta \nabla_w L(w)$。
- **训练核心三步骤**（右下角编号）：
  1. 计算损失函数随每一个模型参数的变化情况（Compute how the loss changes with each parameter）。
  2. 将权重 $w$ 向梯度的反方向移动，以降低损失（Move $w$ to the opposite direction to reduce the loss）。
  3. 在训练数据上不断重复上述过程（Repeat over data）。

### Slide 04 · 回顾：核心数学符号详解

![Slide 04：预测器、目标函数与训练更新公式中各数学符号的逐一说明](/assets/slides/21_dl_data_parallel/slide-04.jpg)

本页将上一页出现的三组公式按模块拆解，逐一说明每个数学符号的含义：

| 模块与公式 | 符号 | 含义说明 |
| :--- | :--- | :--- |
| **预测器**（Predictor）<br>$\hat{y}_i = \dfrac{1}{1 + \exp(-w^\top x_i)}$ | $\hat{y}_i$ | 对样本 $i$ 的预测结果（一个概率值） |
| | $x_i$ | 样本 $i$ 的输入特征向量 |
| | $w$ | 模型权重，在训练过程中学习得到 |
| | $w^\top x_i$ | 权重与输入的内积，得到单个标量打分（$\top$ 表示转置） |
| | $1 / (1 + e^{-z})$ | Sigmoid 函数，将打分 $z$ 映射为 $0\text{–}1$ 之间的概率值 |
| **目标函数**（Objective）<br>$L(w) = \displaystyle\sum_{i=1}^{n} l(y_i, \hat{y}_i) + \lambda \|w\|^2$ | $L(w)$ | 给定一组权重 $w$ 时的总损失值 |
| | $\sum_{i=1\dots n}$ | 对全部 $n$ 个训练样本求和 |
| | $l(y_i, \hat{y}_i)$ | 单样本损失：衡量真实标签 $y_i$ 与预测值 $\hat{y}_i$ 的差距 |
| | $\lambda \|w\|^2$ | 对过大权重的惩罚项（L2 正则化）；$\lambda$ 控制惩罚强度 |
| **训练更新**（Training）<br>$w \leftarrow w - \eta \nabla_w L(w)$ | $\leftarrow$ | 更新赋值操作：用右侧表达式的新值替换 $w$ |
| | $\eta$ | 学习率（learning rate）：决定每一步更新的步长大小 |
| | $\nabla_w L(w)$ | 梯度（gradient）：损失函数上升最快的方向 |
| | $w - \eta \nabla_w L(w)$ | 沿梯度的反方向迈出一步，从而使损失下降 |

### Slide 05 · DNN 训练过程：前向传播阶段

![Slide 05：DNN 训练的三个阶段，重点展示前向传播方向](/assets/slides/21_dl_data_parallel/slide-05.jpg)

机器学习模型的训练通过大量重复执行以下 **3 个阶段** 的迭代完成（Train ML models through many iterations of 3 stages）：

1. **前向传播**（Forward propagation）：将模型应用于一批（batch）输入样本，依次流经各个张量算子完成计算，生成预测输出。
2. **反向传播**（Backward propagation）：沿相反方向运行模型，为每一个可训练权重计算误差信号（error）。
3. **权重更新**（Weight update）：利用损失值更新模型权重。

- **图示说明**：下方计算图左侧为 **模型输入**（Model inputs），右侧为 **模型预测**（Model prediction）；一条从左向右的粗橙色箭头标注 **前向传播**（Forward propagation），示意数据沿网络正向流经各卷积、池化、拼接与全连接算子最终产出预测。

### Slide 06 · DNN 训练过程：反向传播阶段

![Slide 06：DNN 训练的反向传播阶段及损失函数梯度下降示意图](/assets/slides/21_dl_data_parallel/slide-06.jpg)

本页聚焦迭代的第 2 阶段，并对第 2 条描述做了更精确的数学表述：

1. **前向传播**（Forward propagation）：将模型应用于一批输入样本，依次流经各算子计算得到预测结果。
2. **反向传播**（Backward propagation）：反向遍历模型，为每一个可训练权重计算出对应的**梯度**（gradient）$\dfrac{\partial L(w)}{\partial w_i}$。
3. **权重更新**（Weight update）：利用损失值更新模型权重。

- **图示说明**：
  - 左下方计算图下方出现从右向左的粗橙色箭头，标注 **反向传播**（Backward propagation），并有黑色箭头指向网络中的某一层权重，标出其偏导数 $\dfrac{\partial L(w)}{\partial w_i}$。
  - 右下方给出一维凸代价函数 $J(w)$ 随权重 $w$ 变化的抛物线示意：从 **初始权重**（Initial weight）处的黑点出发，虚线切线表示当前点的 **梯度**（Gradient），多个沿曲线向下的小箭头表示沿负梯度方向逐步迭代，最终逼近 **全局代价最小值**（Global cost minimum，$J_{\min}(w)$）。

### Slide 07 · DNN 训练过程：权重更新阶段

![Slide 07：DNN 训练的权重更新公式，突出单样本梯度求和结构](/assets/slides/21_dl_data_parallel/slide-07.jpg)

本页聚焦迭代的第 3 阶段，明确使用反向传播得到的梯度更新权重：

1. **前向传播**（Forward propagation）：将模型应用于一批输入样本，依次流经各算子生成预测。
2. **反向传播**（Backward propagation）：反向运行模型，为每个可训练权重生成梯度。
3. **权重更新**（Weight update）：利用**梯度**（gradients）更新模型权重。

- **权重更新公式**：

$$w_i := w_i - \gamma \frac{\partial L(w)}{\partial w_i} = w_i - \frac{\gamma}{n} \sum_{j=1}^{n} \frac{\partial l_i(w)}{\partial w_i}$$

- **图示高亮**：公式中求和号右侧的偏导项被粗橙色方框框出，旁注 **单个样本的梯度**（Gradients of individual samples，注：课件原式分子下标写作 $l_i(w)$，结合上下文及下一页统一记号，意指批次中第 $j$ 个样本的损失 $l_j(w)$ 对权重的偏导）。该结构清晰表明，总梯度是批次内所有独立样本梯度的算术平均。

### Slide 08 · 如何并行化 DNN 训练

![Slide 08：带完整符号标注的小批量梯度下降更新公式](/assets/slides/21_dl_data_parallel/slide-08.jpg)

核心问题：**我们如何并行化深度神经网络训练？**（How can we parallelize DNN training?）

本页以更紧凑的向量形式重写小批量随机梯度下降（Mini-batch SGD）的迭代公式，并用蓝色箭头逐项标注各成分：

$$w_i := w_i - \gamma \nabla L(w_i) = w_i - \frac{\gamma}{n} \sum_{j=1}^{n} \nabla L_j(w_i)$$

- $w_i$：**参数向量**（Parameter vector）$\rightarrow$ 第 $i$ 轮迭代时的模型权重（weights at iter $i$）。
- $\gamma$：**学习率**（Learning rate）$\rightarrow$ 步长大小（step size）。
- $L(w_i)$：参数 $w_i$ 对应的**损失函数**（Loss function for $w_i$）。
- $\nabla L(w_i)$：损失函数相对于参数的**梯度**（The gradient of the loss function wrt the parameters）。
- $n$：**批大小**（Batch Size），即单次迭代中参与梯度平均的样本总数。

---

## 二、数据并行与梯度聚合通信架构（Slides 09–28）

### Slide 09 · 数据并行基本架构

![Slide 09：数据并行三步流程——切分批次、各 GPU 计算局部梯度、跨 GPU 聚合梯度](/assets/slides/21_dl_data_parallel/slide-09.jpg)

由于损失梯度可以分解为批次内 $n$ 个样本梯度之和（图中用橙色框标出 $\sum_{j=1}^{n} \nabla L_j(w_i)$），我们可以沿数据样本维度切分计算，形成**数据并行**（Data Parallelism）：

- **左侧输入**：一份完整的 **机器学习模型**（ML Model）与一份 **训练数据集**（Training Dataset，用蓝、绿、橙三组叠放的图像图标表示不同数据子集）。
- **中间计算集群**：共 $N$ 块 GPU（`GPU 1`、`GPU 2`、$\dots$、`GPU N`），每块 GPU 上都部署有一份相同的完整模型副本，分别接收对应颜色的数据批次子集。
- **右侧模块**：橙色竖条表示 **梯度聚合**（Gradients Aggregation），汇总全部 $N$ 块 GPU 产出的局部梯度。
- **三步核心执行流程**（页面底部）：
  1. **将训练数据切分为多个批次**（Partition training data into batches）。
  2. **在每块 GPU 上独立计算各自批次的梯度**（Compute the gradients of each batch on a GPU）。
  3. **跨 GPU 聚合梯度**（Aggregate gradients across GPUs）。

### Slide 10 · 数据并行：参数服务器架构

![Slide 10：参数服务器架构示意——工作节点推送梯度并拉取更新后的参数](/assets/slides/21_dl_data_parallel/slide-10.jpg)

本页介绍实现数据并行梯度聚合的第一种经典架构——**参数服务器**（Parameter Server）：

- **架构图示**（左侧）：
  - **底层**：多个数据分片（Data，蓝色圆柱体），分别向对应的 **模型副本**（Model Replicas，每个副本内绘有 4 个黄色参数块）提供训练样本。
  - **顶层**：**参数服务器**（Parameter Servers，横条内含多个绿色参数分片），维护全局模型参数并执行 $p'' = p' + \Delta p$。
  - **双向通信箭头**：每个工作节点向上推送本地梯度 $\Delta p'$，向下拉取更新后的全局参数 $p'$。
- **工作机制**（右侧文字）：
  - 工作节点（Workers）将本地计算得到的梯度推送（push）给参数服务器，并从参数服务器拉取（pull）更新后的模型参数。
  - 聚合公式：对所有工作节点 $k = 1 \dots N$ 求和：

$$\Delta p = \sum_{k=1}^{N} \Delta p'_k$$

  - 参数服务器将所有工作节点的梯度求和后，统一执行一次参数更新（Servers sum all workers' gradients, then update once）。

### Slide 11 · 参数服务器的低效性：中心化通信瓶颈

![Slide 11：参数服务器的中心化通信瓶颈及其拓扑回顾](/assets/slides/21_dl_data_parallel/slide-11.jpg)

- **中心化通信瓶颈**（Centralized communication）：所有工作节点都必须与参数服务器通信以完成权重更新；当工作节点数量庞大时，参数服务器的网络带宽与处理能力迅速饱和，**无法扩展到大规模工作节点集群**（cannot scale to large numbers of workers）。
- **核心设问**：我们如何才能在 DNN 训练中实现**去中心化通信**？（How can we decentralize communication in DNN training?）
- **下方图示**：复现了参数服务器拓扑，直观凸显所有工作节点的双向通信链路全部汇聚到顶部参数服务器这一星型中心瓶颈。

### Slide 12 · 去中心化方案引入：AllReduce 集合归约

![Slide 12：AllReduce 原语定义及 4 个 Rank 的逐元素求和图示](/assets/slides/21_dl_data_parallel/slide-12.jpg)

- **中心化通信瓶颈**（Centralized communication）：所有工作节点都与参数服务器通信以更新权重，难以扩展至大规模节点。
- **如何去中心化 DNN 训练中的通信？**
- **AllReduce 集合通信原语**：在多个设备之间执行**逐元素归约**（perform element-wise reduction across multiple devices），并让每个设备都获得完整的归约结果。
- **下方图示解析**：
  - **操作前**：4 个计算节点 `rank 0`、`rank 1`、`rank 2`、`rank 3` 分别持有各自的本地数组 `in0`（蓝）、`in1`（红）、`in2`（绿）、`in3`（黄）。
  - **操作后**（灰色箭头指向右侧）：4 个节点 `rank 0` 至 `rank 3` 均获得完全相同的输出数组 `out`，其中每个元素满足 `out[i] = sum(inX[i])`（即对所有 rank 的对应位置元素求和）。

### Slide 13 · 实现 AllReduce 的四种经典方法

![Slide 13：四种 AllReduce 实现方式列表](/assets/slides/21_dl_data_parallel/slide-13.jpg)

本页列出执行 AllReduce 的四种代表性算法（Different Ways to Perform AllReduce），接下来将逐一分析它们的通信拓扑、总通信量与延迟特性：

- **朴素 AllReduce**（Naïve AllReduce）
- **环形 AllReduce**（Ring AllReduce）
- **树形 AllReduce**（Tree AllReduce）
- **蝶形 AllReduce**（Butterfly AllReduce）

### Slide 14 · 朴素 AllReduce（Naïve AllReduce）

![Slide 14：朴素 AllReduce 全连接拓扑，4 个工作节点两两互发全量梯度](/assets/slides/21_dl_data_parallel/slide-14.jpg)

- **算法思想**：每个工作节点直接将其本地梯度发送给**所有其他工作节点**（Each worker can send its local gradients to all other workers），随后各节点在本地自行累加。
- **通信量核算**：假设共有 $N$ 个工作节点，每个工作节点包含 $M$ 个参数，则全网总通信量为：

$$\text{Overall communication} = N \times (N - 1) \times M \text{ parameters}$$

- **存在问题**（Issue）：每个工作节点都要与其余全部 $N - 1$ 个工作节点通信，存在与参数服务器**相同的可扩展性问题**（have the same scalability issue as parameter server）。
- **下方图示**：4 个工作节点构成全连接网状拓扑（6 条双向箭头两两相连），各节点初始梯度向量分别为：`Worker A` 为 `[17, 11, 1, 9]`，`Worker B` 为 `[5, 13, 23, 14]`，`Worker C` 为 `[3, 6, 10, 8]`，`Worker D` 为 `[12, 7, 2, 12]`。

### Slide 15 · 环形 AllReduce：环形拓扑与参数切片初始化

![Slide 15：环形 AllReduce 初始状态——4 个工作节点组成逻辑环，参数均分为 4 个切片](/assets/slides/21_dl_data_parallel/slide-15.jpg)

- **拓扑构建与切分**：将 $N$ 个工作节点连接成一个逻辑环（ring），并将每个节点上的 $M$ 个参数均匀划分为 $N$ 个切片（slices），每个切片大小为 $M / N$。
- **第 1 阶段：聚合**（Step 1: Aggregation）：每个工作节点向环上的下一个邻居发送 1 个切片（$M / N$ 个参数）；本页标注“重复 $N$ 次”（注：实际需重复 $N - 1$ 次，自下一页起课件已精确更正为 $N - 1$ 次）。
- **下方图示（初始状态）**：4 个工作节点顺时针组成单向环 `Worker A -> Worker B -> Worker C -> Worker D -> Worker A`，每个节点的 4 个梯度切片分别为：
  - `Worker A`：$[a_0, a_1, a_2, a_3]$
  - `Worker B`：$[b_0, b_1, b_2, b_3]$
  - `Worker C`：$[c_0, c_1, c_2, c_3]$
  - `Worker D`：$[d_0, d_1, d_2, d_3]$

### Slide 16 · 环形 AllReduce：聚合阶段第 1 轮通信

![Slide 16：环形 AllReduce 聚合第 1 轮——各节点错位发送 1 个切片给顺时针下游](/assets/slides/21_dl_data_parallel/slide-16.jpg)

- **拓扑与切分**：构建 $N$ 个工作节点的逻辑环，将 $M$ 个参数切分为 $N$ 个切片。
- **第 1 阶段：聚合**（Step 1: Aggregation）：每个工作节点向环上的下一个节点发送 1 个切片（$M / N$ 个参数）；**重复 $N - 1$ 次**（repeat $N - 1$ times）。
- **图示动画（聚合第 1 轮）**：4 个节点同时错位发送不同编号的切片：
  - `Worker A` 将 $a_0$ 发送给 `Worker B`；
  - `Worker B` 将 $b_1$ 发送给 `Worker C`；
  - `Worker C` 将 $c_2$ 发送给 `Worker D`；
  - `Worker D` 将 $d_3$ 发送给 `Worker A`。
  - 各节点收到上游传来的切片后，立刻与本地相同位置的切片相加（例如 `Worker B` 计算 $a_0 + b_0$）。

### Slide 17 · 环形 AllReduce：聚合阶段第 2 轮通信

![Slide 17：环形 AllReduce 聚合第 2 轮——各节点发送已部分累加的切片](/assets/slides/21_dl_data_parallel/slide-17.jpg)

- **第 1 阶段：聚合**（Step 1: Aggregation，继续执行 $N - 1$ 轮中的第 2 轮）：每个节点将上一轮刚累加得到的部分和切片继续沿环向下游转发：
  - `Worker A` 将 $d_3 + a_3$ 发送给 `Worker B`；
  - `Worker B` 将 $a_0 + b_0$ 发送给 `Worker C`；
  - `Worker C` 将 $b_1 + c_1$ 发送给 `Worker D`；
  - `Worker D` 将 $c_2 + d_2$ 发送给 `Worker A`。
  - 接收节点再次将收到的部分和与自身对应的切片累加（形成 3 节点之和）。

### Slide 18 · 环形 AllReduce：聚合阶段完成状态

![Slide 18：环形 AllReduce 聚合阶段结束——每个工作节点各持有 1/N 完整归约切片](/assets/slides/21_dl_data_parallel/slide-18.jpg)

- **拓扑与切分**：构建 $N$ 节点环，将 $M$ 个参数分为 $N$ 个切片。
- **第 1 阶段：聚合**（Step 1: Aggregation）：每个工作节点向下一个节点发送 1 个切片（$M / N$ 个参数），重复 $N - 1$ 次。
- **第 1 阶段结果**：经过 $N - 1$ 轮（$N = 4$ 时为 3 轮）后，**每个工作节点都恰好拥有某一个切片（$M / N$ 个参数）的完整聚合结果**（After step 1, each worker has the aggregated version of $M/N$ parameters）。
- **图示说明**：记第 $i$ 个切片的全局归约和为 $r_i = a_i + b_i + c_i + d_i$（左下角公式标注）。此时：
  - `Worker A` 持有完整的 $r_1$；
  - `Worker B` 持有完整的 $r_2$；
  - `Worker C` 持有完整的 $r_3$；
  - `Worker D` 持有完整的 $r_0$。
  - 图中的环边箭头同时预告了下一步传输（`A` 发 $r_1$、`B` 发 $r_2$、`C` 发 $r_3$、`D` 发 $r_0$）。这一阶段在集合通信中也称为 **Reduce-Scatter**。

### Slide 19 · 环形 AllReduce：广播阶段启动

![Slide 19：环形 AllReduce 广播阶段启动——各节点沿环转发已聚合完成的切片](/assets/slides/21_dl_data_parallel/slide-19.jpg)

- **第 1 阶段：聚合**（Step 1: Aggregation）：每个节点向环上相邻下一节点发送 1 个切片（$M / N$ 个参数），重复 $N - 1$ 次。
- **第 2 阶段：广播**（Step 2: Broadcast）：每个工作节点向下一个工作节点发送 1 个**已完成聚合的参数切片**，同样**重复 $N - 1$ 次**（repeat $N - 1$ times）。与第 1 阶段不同，接收节点只需用收到的最终聚合切片直接覆盖本地旧值，无需再做加法。
- **图示说明**：`Worker A` 向 `B` 发送 $r_1$，`Worker B` 向 `C` 发送 $r_2$，`Worker C` 向 `D` 发送 $r_3$，`Worker D` 向 `A` 发送 $r_0$，正式启动 **All-Gather** 广播循环。

### Slide 20 · 环形 AllReduce：广播阶段完成状态

![Slide 20：环形 AllReduce 广播阶段结束——所有工作节点均获得完整归约结果 r0 到 r3](/assets/slides/21_dl_data_parallel/slide-20.jpg)

- **第 2 阶段结果**：经过 $N - 1$ 轮环形接力广播后，所有 4 个完整聚合切片 $[r_0, r_1, r_2, r_3]$（其中 $r_i = a_i + b_i + c_i + d_i$）均已传播至环上的每一个节点。
- **图示状态**：`Worker A`、`Worker B`、`Worker C` 与 `Worker D` 的 4 个槽位全部填满 $[r_0, r_1, r_2, r_3]$，全局梯度同步圆满完成。

### Slide 21 · 环形 AllReduce：总通信量分析

![Slide 21：环形 AllReduce 两阶段与总体通信量推导](/assets/slides/21_dl_data_parallel/slide-21.jpg)

本页汇总环形 AllReduce 的全流程与精确通信量：

- **构建逻辑环与切片**：由 $N$ 个工作节点构成环，将 $M$ 个参数划分为 $N$ 个切片。
- **第 1 阶段（Aggregation）**：每步每个工作节点发送 $M / N$ 个参数给下一节点，重复 $N - 1$ 步。
- **第 2 阶段（Broadcast）**：每步每个工作节点发送 $M / N$ 个已聚合参数给下一节点，重复 $N - 1$ 步。
- **全网总通信量**（Overall communication）：$2 \times (N - 1) \times M$ 个参数 $\rightarrow$ 渐近量级为 $2 \times N \times M$：
  - **聚合阶段**（Aggregation）：$(N - 1) \times M$ 个参数（即 $N$ 个节点 $\times$ $(N - 1)$ 步 $\times$ 每步 $M / N$）$\rightarrow$ $N \times M$。
  - **广播阶段**（Broadcast）：$(N - 1) \times M$ 个参数 $\rightarrow$ $N \times M$。

### Slide 22 · 树形 AllReduce：二叉树拓扑与归约广播流程

![Slide 22：7 节点二叉树形 AllReduce 数值示例——自底向上归约至根节点 35 再自顶向下广播](/assets/slides/21_dl_data_parallel/slide-22.jpg)

- **拓扑构建**：将 $N$ 个工作节点组织为一棵树（Construct a tree of $N$ workers）。
- **第 1 阶段：聚合**（Step 1: Aggregation）：每个工作节点将 $M$ 个参数发送给其父节点，沿树自底向上重复 $\log N$ 轮（repeat $\log(N)$ times）。
- **第 2 阶段：广播**（Step 2: Broadcast）：每个工作节点将聚合后的 $M$ 个参数发送给其子节点，沿树自顶向下重复 $\log N$ 轮（repeat $\log(N)$ times）。
- **下方二叉树数值示例**（共 7 个工作节点，单标量示意）：
  - **叶节点初始值**：`Worker 0` 为 `2`，`Worker 1` 为 `5`，`Worker 2` 为 `1`，`Worker 3` 为 `6`。
  - **中间层初始值与向上归约**：`Worker 4` 初始值为 `4`，收到 `2` 和 `5` 后累加得 $2 + 5 + 4 = 11$，向上发送 `11` 给根节点；`Worker 5` 初始值为 `7`，收到 `1` 和 `6` 后累加得 $1 + 6 + 7 = 14$，向上发送 `14` 给根节点。
  - **根节点归约与向下广播**：根节点 `Worker 6` 初始值为 `10`，收到 `11` 和 `14` 后求得全局和 $11 + 14 + 10 = 35$；随后向下将 `35` 广播给 `Worker 4` 与 `Worker 5`，再由二者继续向下广播给 4 个叶节点 `Worker 0` 至 `Worker 3`。

### Slide 23 · 树形 AllReduce：总通信量分析

![Slide 23：树形 AllReduce 的聚合、广播与总通信量汇总](/assets/slides/21_dl_data_parallel/slide-23.jpg)

本页总结树形 AllReduce 的通信量：

- **构建树形拓扑**：由 $N$ 个工作节点组成一棵树。
- **第 1 阶段（Aggregation）**：每个节点向父节点发送 $M$ 个参数，重复 $\log N$ 轮。
- **第 2 阶段（Broadcast）**：每个节点向子节点发送 $M$ 个参数，重复 $\log N$ 轮。
- **全网总通信量**（Overall communication）：$2 \times N \times M$ 个参数（精确值为每条树边双向各传输一次 $M$，共 $2(N - 1)M \approx 2NM$）：
  - **聚合阶段**（Aggregation）：$M \times N$ 个参数。
  - **广播阶段**（Broadcast）：$M \times N$ 个参数。

### Slide 24 · 蝶形网络（Butterfly Network）拓扑结构

![Slide 24：8 节点蝶形网络的三轮配对交换示意，每轮数据覆盖范围翻倍](/assets/slides/21_dl_data_parallel/slide-24.jpg)

本页展示 8 个节点（编号 `0` 到 `7`，各用不同色块区分）在**蝶形网络**（Butterfly Network）中经过 $\log_2 8 = 3$ 轮交叉配对交换后，所有节点同时获得全量 8 份信息的过程：

- **初始状态**：节点 `0` 至 `7` 各自仅持有自身数据块（绿 `0`、棕 `1`、蓝 `2`、黄 `3`、紫 `4`、橄榄 `5`、红 `6`、青 `7`）。
- **第 1 轮交换**（步距 $2^0 = 1$）：相邻偶数与奇数节点两两互换并合并，即 `(0, 1)`、`(2, 3)`、`(4, 5)`、`(6, 7)` 互换，各对分别得到 `{0, 1}`、`{2, 3}`、`{4, 5}`、`{6, 7}`。
- **第 2 轮交换**（步距 $2^1 = 2$）：`(0, 2)`、`(1, 3)` 与 `(4, 6)`、`(5, 7)` 交叉互换并合并，节点 `0–3` 全部得到 `{0, 1, 2, 3}`，节点 `4–7` 全部得到 `{4, 5, 6, 7}`。
- **第 3 轮交换**（步距 $2^2 = 4$）：前半组与后半组跨 4 位配对互换，即 `(0, 4)`、`(1, 5)`、`(2, 6)`、`(3, 7)` 互换并合并，最终全部 8 个节点均获得完整的 `{0, 1, 2, 3, 4, 5, 6, 7}`。

### Slide 25 · 蝶形 AllReduce（Butterfly AllReduce）

![Slide 25：蝶形 AllReduce 算法步骤与总通信量分析](/assets/slides/21_dl_data_parallel/slide-25.jpg)

基于上一页的蝶形网络拓扑，**蝶形 AllReduce**（Butterfly AllReduce）算法流程如下：

- **重复执行 $\log N$ 轮**（Repeat $\log(N)$ times）：
  1. 每个工作节点将其持有的 $M$ 个参数发送给蝶形网络中本轮对应的目标配对节点（Each worker sends $M$ parameters to its target node in the butterfly network）。
  2. 每个工作节点在本地完成梯度聚合（Each worker aggregates gradients locally）。
- **全网总通信量**（Overall communication）：$N \times M \times \log N$ 个参数（每轮全部 $N$ 个节点各发送 $M$ 个参数，共 $\log N$ 轮）。
- **右侧图示**：复现了 8 节点蝶形网络的 3 轮交叉配对交换图，直观展示不切分参数时的递归加倍（Recursive Doubling）通信模式。

### Slide 26 · 不同 AllReduce 方法的总通信量对比

![Slide 26：参数服务器与四种 AllReduce 算法总通信量对比表及核心思考题](/assets/slides/21_dl_data_parallel/slide-26.jpg)

本页将参数服务器与四种 AllReduce 方法的全网总通信量汇总对比：

| 指标 | Parameter Server | Naïve AllReduce | Ring AllReduce | Tree AllReduce | Butterfly AllReduce |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **总通信量**（Overall communication） | $2 \times N \times M$ | $N^2 \times M$ | $2 \times N \times M$ | $2 \times N \times M$ | $N \times M \times \log N$ |

- **思考题**（橙色文字）：虽然 Parameter Server、Ring AllReduce 与 Tree AllReduce 的全网总通信量均为 $2 \times N \times M$，但为什么 **Ring AllReduce 比 Tree AllReduce 和 Parameter Server 更高效且更具可扩展性？**（Question: Ring AllReduce is more efficient and scalable than Tree AllReduce and Parameter Server, why?）

### Slide 27 · 环形、树形 AllReduce 与参数服务器的延迟与扩展性对比

![Slide 27：Ring AllReduce、Tree AllReduce 与 Parameter Server 的关键路径延迟和负载均衡对比](/assets/slides/21_dl_data_parallel/slide-27.jpg)

本页从**单步传输量、串行轮数与关键路径带宽延迟**三个维度揭示了上一页思考题的答案：

- **左侧：环形 AllReduce**（Ring AllReduce）：
  - 每个工作节点每轮仅发送 $M / N$ 个参数，共重复 $2N$ 轮（精确为 $2(N - 1)$ 轮）。
  - **带宽延迟**（Latency）：$O\!\left(\dfrac{M}{N} \times 2N\right) = O(2M)$，与集群规模 $N$ 无关！
- **中间：树形 AllReduce**（Tree AllReduce）：
  - 每个参与发送的工作节点每轮发送完整的 $M$ 个参数，沿树高自底向上再自顶向下共串行 $2 \log N$ 轮（且非叶节点与叶节点负载不均）。
  - **带宽延迟**（Latency）：$O(M \times 2 \log N)$，随节点数对数增长。
- **右侧：参数服务器**（Parameter Server）：
  - 全部 $N$ 个工作节点均需向参数服务器发送 $M$ 个参数，并从服务器接收 $M$ 个参数；服务器侧网卡必须串行吞吐 $2NM$ 的数据量。
  - **带宽延迟**（Latency）：$O(2M \times N)$，随节点数线性恶化。
- **顶部橙色总结：为什么 Ring AllReduce 胜出？**
  - **最优延迟**（Best latency）：在带宽受限的大模型场景中，关键路径通信延迟仅 $O(M)$。
  - **工作负载在所有工作节点间完全均衡**（Balanced workload across workers）：环上每个节点同时收发、职责完全对等。
  - **更强的可扩展性**（More scalable）：每个工作节点总计仅发送 $2M$ 个参数，**与工作节点总数 $N$ 无关**（independent of the number of workers）。

### Slide 28 · 阶段回顾：数据并行核心范式

![Slide 28：数据并行阶段回顾及主流梯度聚合方法总结](/assets/slides/21_dl_data_parallel/slide-28.jpg)

- **核心机制回顾**：在数据并行中，**每个工作节点保存一份完整模型的副本**，并与其他工作节点通信以同步权重更新（Each worker keeps a replica of the entire model and communicates with other workers to synchronize weights updates）。
- **常用梯度聚合方法**（Gradients aggregation methods）：
  - 参数服务器（Parameter Server）
  - 环形 AllReduce（Ring AllReduce）
  - 树形 AllReduce（Tree AllReduce）
  - 蝶形 AllReduce（Butterfly AllReduce）
  - 等等（Etc.）
- **右侧图示**：重申了 GPU 1 至 GPU $N$ 各自持有完整模型副本、处理各自数据批次并汇聚至梯度聚合模块的基本架构。

---

## 三、大模型显存瓶颈与显存占用剖析（Slides 29–41）

### Slide 29 · 传统数据并行的核心局限：显存瓶颈

![Slide 29：数据并行的核心问题——单卡必须容纳整个模型副本，无法训练超大模型](/assets/slides/21_dl_data_parallel/slide-29.jpg)

传统数据并行存在一个致命的显存限制（An Issue with Data Parallelism）：

- **每块 GPU 都必须保存整个模型的一份完整副本**（Each GPU saves a replica of the entire model）。
- **无法训练超出单块 GPU 设备显存容量的大型模型**（Cannot train large models that exceed GPU device memory）。
- **右侧图示**：GPU 1、GPU 2 至 GPU $N$ 内部重复存储了完全相同的完整模型结构，造成了巨大的显存冗余。

### Slide 30 · 大模型训练的计算量与显存规模挑战

![Slide 30：BERT-Large、GPT-2、Turing-NLG 17.2B 与 GPT-3 规模对比表及 Transformer 层结构图](/assets/slides/21_dl_data_parallel/slide-30.jpg)

本页以四代代表性语言模型为例，量化展示了大模型训练在计算量与显存占用上的指数级暴涨（红色粗体突出超大规模模型的惊人开销）：

| 模型指标 | Bert-Large | GPT-2 | Turing 17.2 NLG | GPT-3 |
| :--- | :---: | :---: | :---: | :---: |
| **参数量**（Parameters） | 0.32B | 1.5B | 17.2B | 175B |
| **网络层数**（Layers） | 24 | 48 | 78 | 96 |
| **隐藏层维度**（Hidden Dimension） | 1024 | 1600 | 4256 | 12288 |
| **相对计算量**（Relative Computation） | 1× | 4.7× | **54×** | **547×** |
| **显存占用**（Memory Footprint） | 5.12 GB | 24 GB | **275 GB** | **2800 GB** |

- **右侧架构图**（Pre-LN Transformer 语言模型堆叠示意）：自底向上依次为 `Input` $\rightarrow$ `Input Embedding` 与 `Positional Embedding` 相加 $\rightarrow$ `Dropout` $\rightarrow$ 重复 $\times N$ 次的 `Transformer Layer`（内部包含 `Layer Norm` $\rightarrow$ `Attention` 模块 [`Self Attention & Attention Dropout` $\rightarrow$ `Attention Output` $\rightarrow$ `Dropout`] $\rightarrow$ 残差 `Add` $\rightarrow$ `Layer Norm` $\rightarrow$ `MLP` 模块 [`MLP H -> 4H` $\rightarrow$ `GeLU` $\rightarrow$ `MLP 4H -> H` $\rightarrow$ `Dropout`] $\rightarrow$ 残差 `Add`）$\rightarrow$ `Layer Norm` $\rightarrow$ `Output Embedding` $\rightarrow$ `Softmax` $\rightarrow$ `Output`。

### Slide 31 · 显存墙：主流 GPU 显存容量与大模型需求对比

![Slide 31：将大模型显存需求与 NVIDIA V100/A100 单卡显存容量对比，标出显存溢出](/assets/slides/21_dl_data_parallel/slide-31.jpg)

在上一页对比表的基础上，本页对照当时主流训练卡的硬件显存上限，直接揭示“显存墙”（Memory Wall）：

- **NVIDIA V100 GPU 显存容量**：16 GB / 32 GB。
- **NVIDIA A100 GPU 显存容量**：40 GB / 80 GB。
- **显存溢出**（Out of Memory，橙色大括号将 Turing 17.2 NLG 的 **275 GB** 与 GPT-3 的 **2800 GB** 括起）：这两款模型的训练显存需求远远超出了单张 V100 乃至 A100 80 GB GPU 的显存容量，传统数据并行在此彻底失效。

### Slide 32 · ZeRO：零冗余优化器引入

![Slide 32：ZeRO 零冗余优化器引入与 DeepSpeed 标志](/assets/slides/21_dl_data_parallel/slide-32.jpg)

为突破传统数据并行的显存墙，本讲引入微软 DeepSpeed 提出的 **ZeRO（Zero Redundancy Optimizer，零冗余优化器）**：

- **核心目标**：消除数据并行训练过程中的数据与状态冗余（Eliminating data redundancy in data parallel training）。
- **工程地位**：已成为大型模型数据并行训练中广泛采用的关键技术（A widely used technique for data parallel training of large models）。
- **页面视觉元素**：右上角展示 `deepspeed` 标志，右侧配合标准数据并行多 GPU 示意图，提示 ZeRO 将在保持数据并行高效率的同时重构多卡间的显存布局。

### Slide 33 · 重温随机梯度下降（SGD）

![Slide 33：SGD 伪代码，区分前向计算与反向求导部分](/assets/slides/21_dl_data_parallel/slide-33.jpg)

为准确理解训练过程中到底是什么占据了绝大多数显存，首先重温标准小批量随机梯度下降（Stochastic Gradient Descent，课件标题原拼写为 Stocastic）的伪代码：

```text
For t = 1 to T
    Δw = η × (1/b) Σ_{i=1}^{b} ∇( loss(f_w(x_i, y_i)) )   // compute derivative and update
    w -= Δw                                                // apply update
End
```

- **图示框注**：
  - 绿色方框框出 $\text{loss}(f_w(x_i, y_i))$，标注为 **前向传播**（Forward pass）。
  - 蓝色方框框出梯度算子 $\nabla$，标注为 **反向传播**（Backward pass）。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 34 · 自适应学习率优化器（Adam）

![Slide 34：Adam 优化器伪代码及一阶动量、二阶方差状态更新公式](/assets/slides/21_dl_data_parallel/slide-34.jpg)

现代大模型训练很少使用纯 SGD，而是广泛采用带有自适应学习率的 **Adam 优化器**：

```text
For t = 1 to T
    g = (1/b) Σ_{i=1}^{b} ∇( loss(f_w(x_i, y_i)) )
    Δw = adam(g)
    w -= Δw    // apply update
End
```

- **右侧蓝色方框**（展开 `Δw = adam(g)` 的内部状态与计算公式，忠实呈现原图内容）：

$$\nu_t = \beta_1 * \nu_{t-1} - (1 - \beta_1) * g_t$$

$$s_t = \beta_2 * s_{t-1} - (1 - \beta_2) * g_t^2$$

$$\Delta \omega_t = -\eta \frac{\nu_t}{\sqrt{s_t + \epsilon}} * g_t$$

  - 图中符号说明：
    - $g_t$：时刻 $t$ 沿权重 $\omega^j$ 的梯度（Gradient at time $t$ along $\omega^j$）。
    - $\nu_t$：沿权重 $\omega_j$ 的梯度指数移动平均，即**动量**（Exponential Average of gradients along $\omega_j$）。
    - $s_t$：沿权重 $\omega_j$ 的梯度平方指数移动平均，即**方差**（Exponential Average of squares of gradients along $\omega_j$）。
    - $\beta_1, \beta_2$：超参数（Hyperparameters）。
  - 注：原幻灯片右框引用的公式配图带有笔误（标准 Kingma & Ba 2014 论文中动量与方差递推项为加号 $+ (1-\beta_1)g_t$ 与 $+ (1-\beta_2)g_t^2$，且更新项为 $\Delta \omega_t = \eta \frac{\hat{\nu}_t}{\sqrt{\hat{s}_t} + \epsilon}$，不含多余因子 $\cdot g_t$），但其核心体系结构含义不变：**Adam 必须为每一个模型参数额外持久化维护动量 $\nu_t$ 和方差 $s_t$ 两个与参数同维度的状态张量**。
- *参考文献：[1] Kingma and Ba, "Adam: A Method for Stochastic Optimization", 2014, https://arxiv.org/abs/1412.6980*

### Slide 35 · 回顾：面向语言模型的 Transformer 架构

![Slide 35：经典 Transformer 编解码器架构图与多层堆叠示意](/assets/slides/21_dl_data_parallel/slide-35.jpg)

本页快速回顾语言模型的核心骨架——**Transformer** 架构：

- **左图（原始论文架构图）**：左侧为堆叠 $N\times$ 层的 **编码器**（Encoder，输入经 `Input Embedding` + `Positional Encoding` 后，逐层经过 `Multi-Head Attention`、`Add & Norm`、`Feed Forward`、`Add & Norm`）；右侧为堆叠 $N\times$ 层的 **解码器**（Decoder，右移输出经 `Output Embedding` + `Positional Encoding` 后，逐层经过 `Masked Multi-Head Attention`、`Add & Norm`、交叉 `Multi-Head Attention`、`Add & Norm`、`Feed Forward`、`Add & Norm`，最后经 `Linear` 与 `Softmax` 输出词表概率 `Output Probabilities`）。
- **右图（6 层编解码器展开示例）**：法语句子 `INPUT: Je suis étudiant` 自底向上流经 6 层绿色 `ENCODER` 堆叠，顶层编码表示并行馈入全部 6 层粉色 `DECODER`，最终解码生成英文翻译 `OUTPUT: I am a student`。
- *参考文献：Ashish Vaswani et al., Attention is all you need.*

### Slide 36 · 理解显存占用：16 层 Transformer 数据并行示意

![Slide 36：两块 GPU 上运行 16 层 Transformer 数据并行的基线模型示意](/assets/slides/21_dl_data_parallel/slide-36.jpg)

为直观拆解训练期间的显存构成，后续动画以一个运行在 **2 块 GPU（$\text{GPU}_0$ 与 $\text{GPU}_1$）上的 16 层 Transformer 模型**为例：

- **数据切分**：输入批次划分为粉色的 $\text{Data}_0$（送入 $\text{GPU}_0$）与紫色的 $\text{Data}_1$（送入 $\text{GPU}_1$）。
- **模型堆叠**：每块 GPU 上各自水平排列 16 个圆角白框，代表完整的 **16 层 Transformer 堆叠**（Transformer stack），其中 **1 个圆角白框 = 1 层**（A 16-layer transformer model, 1 box = 1 layer）。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 37 · 理解显存占用：单层对应的显存网格映射

![Slide 37：用竖直网格列可视化每一层 Transformer 占用的 GPU 显存](/assets/slides/21_dl_data_parallel/slide-37.jpg)

本页建立后续全部 ZeRO 动画的显存网格图例约定：

- 在 $\text{GPU}_0$ 与 $\text{GPU}_1$ 的 16 层 Transformer 下方，绘制了一片由彩色小方格组成的显存网格矩阵（横向上每 1 层对应 2 列小格，纵向上共 10 行：1 行蓝、1 行橙、8 行绿）。
- **红色竖框高亮**：第 1 层 Transformer（变为浅蓝色）正下方被红框圈出的一竖条网格，直观展示 **每一个方格代表对应 Transformer 层所占用的 GPU 显存**（Each cell represents GPU memory used by its corresponding transformer layer）。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 38 · 理解显存占用：FP16 模型参数

![Slide 38：显存网格第 1 行高亮——FP16 模型参数](/assets/slides/21_dl_data_parallel/slide-38.jpg)

在混合精度训练（Mixed-Precision Training）中，逐行拆解每块 GPU 存储的状态：

- **FP16 参数**（FP16 parameter）：图中最顶端的 **1 行深蓝色方格**在 $\text{GPU}_0$ 和 $\text{GPU}_1$ 上同时高亮，标注 `FP16 Parameters`，用于加速前向与反向传播中的矩阵运算。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 39 · 理解显存占用：FP16 梯度

![Slide 39：显存网格第 2 行高亮——FP16 梯度](/assets/slides/21_dl_data_parallel/slide-39.jpg)

- **FP16 参数**（FP16 parameter）
- **FP16 梯度**（FP16 Gradients）：图中第 2 行的 **1 行金黄色/橙色方格**在两块 GPU 上同时高亮，标注 `FP16 Gradient`，用于存放反向传播产生的半精度梯度。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 40 · 理解显存占用：FP32 优化器状态

![Slide 40：显存网格底部 8 行全部高亮——FP32 优化器状态占据绝对大头](/assets/slides/21_dl_data_parallel/slide-40.jpg)

- **FP16 参数**（FP16 parameter）
- **FP16 梯度**（FP16 Gradients）
- **FP32 优化器状态**（FP32 Optimizer States）：图中底部 **8 行亮绿色方格**（每项状态占 2 行，对应单精度 FP32 是半精度 FP16 字节数的 2 倍），包含四大部分：
  - **FP32 梯度**（FP32 Gradient）
  - **FP32 方差**（FP32 Variance）
  - **FP32 动量**（FP32 Momentum）
  - **FP32 主参数副本**（FP32 Parameters，保证小步长更新时不发生半精度下溢）
- 从网格面积即可一眼看出：**FP32 优化器状态占据了模型状态总显存的绝对主导份额！**
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 41 · 理解显存占用：总显存定量核算

![Slide 41：混合精度 Adam 训练下每参数 20 字节的精确显存计算](/assets/slides/21_dl_data_parallel/slide-41.jpg)

令 $M$ 表示模型的总参数量（$M =$ number of parameters in the model），本页给出混合精度 Adam 训练时每块 GPU 的静态显存定量核算：

- **FP16 参数**：$2M$ 字节（每个 FP16 参数占 2 字节）。
- **FP16 梯度**：$2M$ 字节（每个 FP16 梯度占 2 字节）。
- **FP32 优化器状态**：$16M$ 字节（4 份 FP32 状态：Gradients、Variance、Momentum、Parameters，每份 $4M$ 字节，共 $4 \times 4M = 16M$ 字节；*注：若实现中不单独持久化 FP32 梯度副本，仅存 Variance、Momentum、Parameters 三项，则为 $12M$ 字节，对应后文公式中的 $K = 12$*）。
- **典型算例**：一个 **1B（10 亿）参数**的模型，仅上述三项就需要：

$$(2 + 2 + 16) \times 1\text{B} = 20\text{ GB / GPU}$$

- **尚未计入的动态显存开销**（Memory consumption doesn't include）：
  - 输入数据批次（Input batch）与前向传播产生的中间激活值（activations）。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

---

## 四、ZeRO Stage 1：切分优化器状态（Slides 42–67）

### Slide 42 · ZeRO-DP 三阶段渐进切分总览

![Slide 42：ZeRO-DP 相比基线数据并行的三阶段显存切分示意（Pos、Pos+g、Pos+g+p）](/assets/slides/21_dl_data_parallel/slide-42.jpg)

**ZeRO-DP（ZeRO powered Data Parallelism）** 的核心思想是消除跨数据并行进程之间的显存冗余，分为三个渐进阶段：

- **ZeRO 消除跨数据并行进程的冗余**（ZeRO removes the redundancy across data parallel process）。
- **Stage 1（$P_{\text{os}}$）**：切分优化器状态（partitioning optimizer states）。
- **Stage 2（$P_{\text{os+g}}$）**：进一步切分梯度（partitioning gradients）。
- **Stage 3（$P_{\text{os+g+p}}$）**：进一步切分模型参数（partitioning parameters）。
- **下方对比图示**（跨 `gpu0`、$\dots$、`gpui`、$\dots$、`gpuN-1`，蓝色 = Parameters，橙色 = Gradients，绿色 = Optimizer States）：
  - **Baseline**：每张 GPU 完整复制全部蓝、橙、绿三层块。
  - **$P_{\text{os}}$（Stage 1）**：每张 GPU 保留完整蓝色参数条与橙色梯度条，但绿色优化器状态仅保留属于自己负责的 $1/N$ 竖条。
  - **$P_{\text{os+g}}$（Stage 2）**：每张 GPU 仅保留完整蓝色参数条，橙色梯度与绿色优化器状态均只保留各自负责的 $1/N$ 竖条。
  - **$P_{\text{os+g+p}}$（Stage 3）**：参数、梯度、优化器状态三者全部均匀切分为 $1/N$，每张 GPU 不再存在任何全量冗余副本。

### Slide 43 · ZeRO Stage 1：基线显存布局与激活空间

![Slide 43：ZeRO Stage 1 动画起点——展示含顶部 Activations 栏的初始 16 层双卡布局](/assets/slides/21_dl_data_parallel/slide-43.jpg)

- **ZeRO Stage 1**（动画演示起点）。
- **图示说明**：在 $\text{GPU}_0$（处理 $\text{Data}_0$）与 $\text{GPU}_1$（处理 $\text{Data}_1$）的 16 层 Transformer 堆叠正上方，新增了一行灰色网格栏标注 **激活值**（Activations），用于记录前向传播逐层生成的中间激活；下方仍是未切分前的完整参数、梯度与优化器状态基线网格。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 44 · ZeRO Stage 1：跨 GPU 切分优化器状态

![Slide 44：ZeRO Stage 1 将优化器状态均匀切分，GPU0 负责前 8 层、GPU1 负责后 8 层](/assets/slides/21_dl_data_parallel/slide-44.jpg)

- **ZeRO Stage 1**
- **跨 GPU 切分优化器状态**（Partitions optimizer states across GPUs）。
- **图示变化**：
  - $\text{GPU}_0$ 仅保留第 1–8 层（左半部分）对应的绿色优化器状态，彻底释放第 9–16 层的优化器状态显存；
  - $\text{GPU}_1$ 仅保留第 9–16 层（右半部分）对应的绿色优化器状态，彻底释放第 1–8 层的优化器状态显存；
  - 两块 GPU 仍各自保留完整的 16 层 FP16 参数与 FP16 梯度空间，且第 1 层 FP16 参数格已高亮为亮蓝色，准备开始前向传播。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 45 · ZeRO Stage 1：前向传播（第 1 层）

![Slide 45：ZeRO Stage 1 前向传播第 1 层——读取第 1 层参数并生成第 1 层激活值](/assets/slides/21_dl_data_parallel/slide-45.jpg)

- **ZeRO Stage 1**：跨 GPU 切分优化器状态。
- **沿 Transformer 块执行前向传播**（Run Forward across the transformer blocks）。
- **图示动画进度（第 1 / 16 层）**：$\text{GPU}_0$ 与 $\text{GPU}_1$ 各自读取第 1 层的 FP16 参数（下方亮蓝格），对各自数据批次 $\text{Data}_0$ 与 $\text{Data}_1$ 执行第 1 层 Transformer 计算（第 1 个层框变蓝），并在顶部 `Activations` 栏生成第 1 层激活值（上方亮蓝格）。页面右下角出现标准三色图例（Parameters 蓝、Gradients 橙、Optimizer States 绿）。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 46 · ZeRO Stage 1：前向传播（第 2 层）

![Slide 46：ZeRO Stage 1 前向传播推进至第 2 层](/assets/slides/21_dl_data_parallel/slide-46.jpg)

- **ZeRO Stage 1**：跨 GPU 切分优化器状态，沿 Transformer 块执行前向传播。
- **图示动画进度（第 2 / 16 层）**：两块 GPU 同步推进至第 2 层 Transformer，第 1–2 层方框变蓝，对应的 FP16 参数被读取，顶部 `Activations` 栏累积至第 2 层激活值。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 47 · ZeRO Stage 1：前向传播（第 4 层）

![Slide 47：ZeRO Stage 1 前向传播推进至第 4 层](/assets/slides/21_dl_data_parallel/slide-47.jpg)

- **ZeRO Stage 1**：跨 GPU 切分优化器状态，沿 Transformer 块执行前向传播。
- **图示动画进度（第 4 / 16 层）**：前向计算顺利推进至第 4 层（前 4 个 Transformer 块变蓝，对应前 4 层的参数均已访问并保存好前 4 层的激活值）。由于每块 GPU 持有全量 FP16 参数，前向传播期间无需任何跨卡参数通信。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 48 · ZeRO Stage 1：前向传播（第 8 层）

![Slide 48：ZeRO Stage 1 前向传播推进至第 8 层（网络中点）](/assets/slides/21_dl_data_parallel/slide-48.jpg)

- **ZeRO Stage 1**：跨 GPU 切分优化器状态，沿 Transformer 块执行前向传播。
- **图示动画进度（第 8 / 16 层）**：前向计算推进至第 8 层，正好到达 16 层堆叠的中点（即 $\text{GPU}_0$ 负责优化器状态的分区边界），前 8 层激活值已全部写入两卡各自的 `Activations` 栏。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 49 · ZeRO Stage 1：前向传播（第 11 层）

![Slide 49：ZeRO Stage 1 前向传播跨越分区边界推进至第 11 层](/assets/slides/21_dl_data_parallel/slide-49.jpg)

- **ZeRO Stage 1**：跨 GPU 切分优化器状态，沿 Transformer 块执行前向传播。
- **图示动画进度（第 11 / 16 层）**：前向计算继续向右跨越中点推进至第 11 层。尽管 $\text{GPU}_0$ 下方没有第 9–16 层的优化器状态，但它仍完整持有这些层的 FP16 参数，因此能无缝完成前向推理。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 50 · ZeRO Stage 1：前向传播完成全部 16 层

![Slide 50：ZeRO Stage 1 前向传播完成全部 16 层 Transformer 计算](/assets/slides/21_dl_data_parallel/slide-50.jpg)

- **ZeRO Stage 1**：跨 GPU 切分优化器状态，沿 Transformer 块执行前向传播。
- **图示动画进度（第 16 / 16 层）**：全部 16 个 Transformer 块均已完成前向计算（全部变蓝），两块 GPU 顶部 `Activations` 栏已填满所有 16 层的中间激活值。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 51 · ZeRO Stage 1：计算损失值（Loss）

![Slide 51：ZeRO Stage 1 前向传播结束，两块 GPU 各自计算本地批次的 Loss](/assets/slides/21_dl_data_parallel/slide-51.jpg)

- **ZeRO Stage 1**：跨 GPU 切分优化器状态，沿 Transformer 块执行前向传播。
- **图示变化**：在两块 GPU 第 16 层 Transformer 的右侧，均出现了黄色竖条 **损失值**（Loss），表明两卡分别根据本地数据子批 $\text{Data}_0$ 和 $\text{Data}_1$ 计算出了前向损失。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 52 · ZeRO Stage 1：准备反向传播生成 FP16 梯度

![Slide 52：ZeRO Stage 1 引入第 4 步——启动反向传播以生成 FP16 梯度](/assets/slides/21_dl_data_parallel/slide-52.jpg)

- **ZeRO Stage 1**
- **跨 GPU 切分优化器状态**（Partitions optimizer states across GPUs）
- **沿 Transformer 块执行前向传播**（Run Forward across the transformer blocks）
- **新增步骤**：**执行反向传播以生成 FP16 梯度**（Backward propagation to generate FP16 gradients）。
- **图示说明**：两卡刚产出 Loss，整条 FP16 梯度栏尚处于浅橙色空白待填充状态，即将从第 16 层开始反向求导。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 53 · ZeRO Stage 1：反向传播（第 16 层）

![Slide 53：ZeRO Stage 1 反向传播启动，完成第 16 层并生成该层 FP16 梯度](/assets/slides/21_dl_data_parallel/slide-53.jpg)

- **ZeRO Stage 1**：反向传播生成 FP16 梯度。
- **图示动画进度（反向第 16 层）**：第 16 层 Transformer 块由蓝变黄，其下方对应的 FP16 梯度格变为深橙色，表示两块 GPU 已利用顶部的激活值与该层 FP16 参数计算出第 16 层的本地 FP16 梯度。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 54 · ZeRO Stage 1：反向传播（第 14–16 层）

![Slide 54：ZeRO Stage 1 反向传播推进至第 14 层，累计生成最后 3 层 FP16 梯度](/assets/slides/21_dl_data_parallel/slide-54.jpg)

- **ZeRO Stage 1**：反向传播生成 FP16 梯度。
- **图示动画进度（反向第 14–16 层）**：反向计算从右向左推进至第 14 层（最后 3 个层框变为黄色），第 14–16 层的 FP16 梯度格已依次填入两块 GPU 的梯度栏中。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 55 · ZeRO Stage 1：反向传播（第 9–16 层）

![Slide 55：ZeRO Stage 1 反向传播完成右半部分第 9–16 层](/assets/slides/21_dl_data_parallel/slide-55.jpg)

- **ZeRO Stage 1**：反向传播生成 FP16 梯度。
- **图示动画进度（反向第 9–16 层）**：反向传播推进至第 9 层，完成模型后半段全部 8 层的梯度计算（右半边 8 个层框变黄，对应 8 层的 FP16 梯度均已生成）。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 56 · ZeRO Stage 1：反向传播（第 5–16 层）

![Slide 56：ZeRO Stage 1 反向传播推进至第 5 层，累计完成 12 层梯度计算](/assets/slides/21_dl_data_parallel/slide-56.jpg)

- **ZeRO Stage 1**：反向传播生成 FP16 梯度。
- **图示动画进度（反向第 5–16 层）**：反向传播继续向左跨越中点推进至第 5 层，第 5–16 层共 12 层的 FP16 梯度已在两块 GPU 上计算完毕。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 57 · ZeRO Stage 1：反向传播完成全部 16 层

![Slide 57：ZeRO Stage 1 反向传播推进至第 1 层，全部 16 层 FP16 梯度生成完毕](/assets/slides/21_dl_data_parallel/slide-57.jpg)

- **ZeRO Stage 1**：反向传播生成 FP16 梯度。
- **图示动画进度（反向第 1–16 层）**：全部 16 个 Transformer 块均变为黄色，最左侧第 1 层的 FP16 梯度格点亮为深橙色，两块 GPU 各自算出了完整的 16 层本地 FP16 梯度。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 58 · ZeRO Stage 1：FP16 梯度 AllReduce 求平均

![Slide 58：ZeRO Stage 1 对全部 16 层 FP16 梯度执行 AllReduce 求平均](/assets/slides/21_dl_data_parallel/slide-58.jpg)

- **步骤更新**：**执行反向传播生成 FP16 梯度，并通过 AllReduce 求平均**（Backward propagation to generate FP16 gradients and AllReduce to average）。
- **图示状态**：两块 GPU 全部 16 层的 FP16 梯度栏均变为均一的亮金黄色，表示全层本地梯度已经就绪，即将/正在通过跨卡归约得到全局平均梯度。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 59 · ZeRO Stage 1：归约后各 GPU 锁定负责分区的梯度

![Slide 59：归约后 GPU0 选中第 1–8 层梯度、GPU1 选中第 9–16 层梯度用于本地优化器更新](/assets/slides/21_dl_data_parallel/slide-59.jpg)

- **步骤说明**：执行反向传播生成 FP16 梯度并归约求平均（Backward propagation to generate FP16 gradients and AllReduce to average；在实际 ZeRO Stage 1 实现中，此步只需执行一次 **Reduce-Scatter** 即可让每卡获得所负责分区的平均梯度，通信量仅为传统 AllReduce 的一半）。
- **图示变化**：
  - $\text{GPU}_0$ 仅高亮选定了第 1–8 层（左半部分）的平均梯度（深橙色），正对其下方的第 1–8 层优化器状态；
  - $\text{GPU}_1$ 仅高亮选定了第 9–16 层（右半部分）的平均梯度（深橙色），正对其下方的第 9–16 层优化器状态。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 60 · ZeRO Stage 1：Adam 更新（写入 FP32 梯度）

![Slide 60：ZeRO Stage 1 启动 Adam 优化器更新——高亮并写入各自分区的 FP32 梯度](/assets/slides/21_dl_data_parallel/slide-60.jpg)

- **新增步骤**：**使用 Adam 优化器更新 FP32 权重**（Update the FP32 weights with ADAM optimizer）。
- **图示变化**：在两块 GPU 各自持有的优化器状态分区中，最顶部 2 行绿色方格亮起（对应 **FP32 Gradient**）：$\text{GPU}_0$ 仅将第 1–8 层的平均 FP16 梯度转为 FP32，而 $\text{GPU}_1$ 仅处理第 9–16 层。优化器计算量也随之按 GPU 数量均匀分摊。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 61 · ZeRO Stage 1：Adam 更新（更新 FP32 方差）

![Slide 61：ZeRO Stage 1 Adam 更新第 2 步——更新各自分区的 FP32 方差状态](/assets/slides/21_dl_data_parallel/slide-61.jpg)

- **要点精简回顾**：
  - 沿 Transformer 块执行前向传播（Run Forward across the transformer blocks）。
  - 反向传播生成 FP16 梯度并通过 AllReduce 求平均（Backward propagation to generate FP16 gradients and AllReduce to average）。
  - 使用 Adam 优化器更新 FP32 权重（Update the FP32 weights with ADAM optimizer）。
- **图示变化**：优化器状态网格的第 3–4 行变为亮绿色（对应 **FP32 Variance**），两块 GPU 并行更新各自负责的半数参数的二阶矩（方差）状态。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 62 · ZeRO Stage 1：Adam 更新（更新 FP32 动量）

![Slide 62：ZeRO Stage 1 Adam 更新第 3 步——更新各自分区的 FP32 动量状态](/assets/slides/21_dl_data_parallel/slide-62.jpg)

- **图示变化**：优化器状态网格的第 5–6 行变为亮绿色（对应 **FP32 Momentum**），$\text{GPU}_0$ 更新第 1–8 层的一阶矩（动量），$\text{GPU}_1$ 更新第 9–16 层的一阶矩（动量），底部的 FP32 主权重行尚未更新。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 63 · ZeRO Stage 1：Adam 更新（更新 FP32 主权重）

![Slide 63：ZeRO Stage 1 Adam 更新第 4 步——用蓝色方框高亮并更新各自分区的 FP32 主权重](/assets/slides/21_dl_data_parallel/slide-63.jpg)

- **图示变化**：优化器状态网格最底部的第 7–8 行全部亮起并用**蓝色矩形框**圈出（对应 **FP32 Parameters**）：两块 GPU 结合刚更新好的方差与动量，分别在本地更新各自负责分区的 FP32 主权重副本（$\text{GPU}_0$ 更新第 1–8 层，$\text{GPU}_1$ 更新第 9–16 层）。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 64 · ZeRO Stage 1：将更新后的 FP32 权重回写至 FP16 权重

![Slide 64：ZeRO Stage 1 将更新完毕的局部 FP32 主权重向下转换回写到对应的 FP16 权重分区](/assets/slides/21_dl_data_parallel/slide-64.jpg)

- **新增步骤**：**更新 FP16 权重**（Update the FP16 weights）。
- **图示变化**：两块 GPU 上各出现一条弯曲的蓝色箭头，将底部蓝框内刚更新完的 **FP32 主权重** 向上投影并回写到顶部蓝框内的 **FP16 权重** 对应分区中：
  - $\text{GPU}_0$ 上第 1–8 层的 FP16 权重变为**深蓝色**（最新值），第 9–16 层仍为浅蓝色（旧值）；
  - $\text{GPU}_1$ 上第 9–16 层的 FP16 权重变为**深蓝色**（最新值），第 1–8 层仍为浅蓝色（旧值）。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 65 · ZeRO Stage 1：准备对 FP16 权重执行 AllGather

![Slide 65：ZeRO Stage 1 引入最后一步——准备执行 AllGather 同步各卡更新后的 FP16 权重](/assets/slides/21_dl_data_parallel/slide-65.jpg)

- **完整流程与新增最终步**：
  - 沿 Transformer 块执行前向传播（Run Forward across the transformer blocks）。
  - 反向传播生成 FP16 梯度并通过 AllReduce 求平均（Backward propagation to generate FP16 gradients and AllReduce to average）。
  - 使用 Adam 优化器更新 FP32 权重（Update the FP32 weights with ADAM optimizer）。
  - 更新 FP16 权重（Update the FP16 weights）。
  - **对 FP16 权重执行 AllGather 以完成本轮迭代**（All Gather the FP16 weights to complete the iteration）。
- **图示状态**（AllGather 之前）：$\text{GPU}_0$ 仅有前 8 层为深蓝色新权重，$\text{GPU}_1$ 仅有后 8 层为深蓝色新权重，双方互缺对方负责的半数更新权重。
- *来源标注：Adapted from Minjia Zhang, DeepSpeed Presentation*

### Slide 66 · ZeRO Stage 1：完成 FP16 权重 AllGather 与本轮迭代

![Slide 66：ZeRO Stage 1 执行 AllGather 后两块 GPU 均获得全部 16 层最新深蓝色 FP16 权重](/assets/slides/21_dl_data_parallel/slide-66.jpg)

- **图示状态**（AllGather 完成）：$\text{GPU}_0$ 将第 1–8 层新权重发给 $\text{GPU}_1$，$\text{GPU}_1$ 将第 9–16 层新权重发给 $\text{GPU}_0$；完成后，两块 GPU 的全部 16 层 FP16 权重均变为统一的**深蓝色**，标志本轮迭代结束并可直接进入下一轮前向传播。
- **通信量等价洞察**：若反向归约采用 Reduce-Scatter（每卡发送 $M$ 字节）且权重同步采用 AllGather（每卡发送 $M$ 字节），二者总通信量恰好等于传统数据并行的一次 AllReduce（$2M$ 字节），因此在 **不增加通信开销**（$1\times$ 通信量）的前提下实现了优化器状态的线性显存压缩。

### Slide 67 · ZeRO 三阶段显存收益与通信量定量对比

![Slide 67：ZeRO Baseline、Stage 1、Stage 2 与 Stage 3 的显存公式、7.5B 模型 64 卡算例与通信量对比表](/assets/slides/21_dl_data_parallel/slide-67.jpg)

本页展示了 ZeRO 论文的核心定量对比表，给出三个阶段渐进式的显存节省与通信量代价：

- **渐进式显存节省与通信量**（Progressive memory savings and communication volume）。
- **真实落地案例**：微软 **Turing-NLG 17.2B**（课件原写作 Turning NLR 17.2B）正是基于 **ZeRO Stage 1 与 Megatron** 联合驱动训练而成。

下表完整转录了图中的显存公式、算例（设优化器状态系数 $K = 12$，模型参数量 $\Psi = 7.5\text{B}$，数据并行度 $N_d = 64$）及相对通信量：

| 方案与阶段 | 显存切分策略 | 单卡显存公式（字节） | 算例：$K=12, \Psi=7.5\text{B}, N_d=64$ | 相对通信量 |
| :--- | :--- | :---: | :---: | :---: |
| **Baseline** | 无切分（全量复制） | $(2 + 2 + K) \cdot \Psi$ | 120 GB | 1× |
| **Stage 1**（$P_{\text{os}}$） | 切分优化器状态 | $2\Psi + 2\Psi + \dfrac{K \cdot \Psi}{N_d}$ | 31.4 GB | 1× |
| **Stage 2**（$P_{\text{os+g}}$） | 切分优化器状态 + 梯度 | $2\Psi + \dfrac{(2 + K) \cdot \Psi}{N_d}$ | 16.6 GB | 1× |
| **Stage 3**（$P_{\text{os+g+p}}$） | 切分优化器状态 + 梯度 + 参数 | $\dfrac{(2 + 2 + K) \cdot \Psi}{N_d}$ | 1.9 GB | 1.5× |

- **算例解读**：在 64 卡数据并行下，仅启用 **Stage 1** 即可将 7.5B 模型的单卡模型状态显存从 **120 GB** 锐减近 4 倍至 **31.4 GB**，且通信量保持 **1×** 不变；进一步启用 **Stage 2** 可降至 **16.6 GB**（约 7.2 倍节省，通信量仍为 **1×**）；启用 **Stage 3** 则实现与卡数成正比的 **64 倍**线性压缩至 **1.9 GB**，仅付出 **1.5×** 通信量。

---

## 五、ZeRO Stage 2 与 Stage 3：切分梯度与模型参数（Slides 68–81）

### Slide 68 · ZeRO Stage 2：梯度切分的前向状态与反向启动

![Slide 68：ZeRO Stage 2 前向过程与 Stage 1 相同，反向传播从第 16 层启动](/assets/slides/21_dl_data_parallel/slide-68.jpg)

进入 **ZeRO Stage 2：切分梯度**（Partitioning Gradients）：

- **跨 GPU 切分梯度**（Partitioning gradients across GPUs）。
- **前向传播过程与 Stage 1 完全相同**（The forward process remains the same as stage 1）。
- **图示说明**：前向传播结束后，两块 GPU 均生成了完整激活值与 `Loss`，并开始第 16 层（最后一层）的反向传播（第 16 层变黄，两卡在第 16 层各自产生深橙色的本地 FP16 梯度）。

### Slide 69 · ZeRO Stage 2：逐层反向后立即执行梯度归约

![Slide 69：ZeRO Stage 2 在第 16 层反向传播完成后立即触发跨卡梯度归约](/assets/slides/21_dl_data_parallel/slide-69.jpg)

- **跨 GPU 切分梯度**（Partitioning gradients across GPUs）。
- **在每一层反向传播结束后立即执行梯度归约**（Perform AllReduce right after back propagation of each layer；实际只需向负责该层参数更新的 GPU 执行 Reduce）。
- **图示变化**：一条标注 `AllReduce` 的蓝色箭头从 $\text{GPU}_0$ 的第 16 层梯度格直接指向 $\text{GPU}_1$ 的第 16 层梯度格（因为第 9–16 层的优化器状态归 $\text{GPU}_1$ 负责）。

### Slide 70 · ZeRO Stage 2：归约后仅单卡保留梯度并释放冗余（第 16 层完成、第 15 层归约）

![Slide 70：第 16 层梯度归约后仅由 GPU1 保留、GPU0 立即释放，同时推进第 15 层反向与归约](/assets/slides/21_dl_data_parallel/slide-70.jpg)

- **跨 GPU 切分梯度**（Partitioning gradients across GPUs）。
- **归约之后仅有 1 块 GPU 保留该层梯度**（Only one GPU keeps the gradients after AllReduce）。
- **图示变化**：
  - $\text{GPU}_0$ 上第 16 层原本的梯度格被**立即释放清空**（出现明显空白缺口），不再占用显存；
  - 只有负责更新第 16 层参数的 $\text{GPU}_1$ 保留了归约后的第 16 层梯度（变为金黄色）；
  - 与此同时，反向传播推进到第 15 层，两卡生成第 15 层本地梯度（深橙色），并再次通过蓝色箭头从 $\text{GPU}_0$ 归约至 $\text{GPU}_1$。

### Slide 71 · ZeRO Stage 2：逐层归约至负责参数更新的 GPU（第 14 层）

![Slide 71：ZeRO Stage 2 逐层释放冗余梯度并推进至第 14 层](/assets/slides/21_dl_data_parallel/slide-71.jpg)

- **跨 GPU 切分梯度**（Partitioning gradients across GPUs）。
- **将梯度归约到负责更新对应参数的 GPU 上**（Reduce gradients on GPUs responsible for updating parameters）。
- **图示变化**：$\text{GPU}_0$ 上第 15、16 层的梯度显存均已清空释放，$\text{GPU}_1$ 累积保留了第 15、16 层的归约梯度（金黄色）；当前正在对第 14 层的本地梯度（深橙色）执行向 $\text{GPU}_1$ 的归约。

### Slide 72 · ZeRO Stage 2：逐层归约至负责参数更新的 GPU（第 13 层）

![Slide 72：ZeRO Stage 2 继续逐层归约并释放，推进至第 13 层](/assets/slides/21_dl_data_parallel/slide-72.jpg)

- **跨 GPU 切分梯度**（Partitioning gradients across GPUs）。
- **将梯度归约到负责更新对应参数的 GPU 上**（Reduce gradients on GPUs responsible for updating parameters）。
- **图示变化**：$\text{GPU}_0$ 上第 14、15、16 层的梯度空间全部释放，$\text{GPU}_1$ 保留了这 3 层的归约梯度；蓝色归约箭头推进至第 13 层。当反向传播跨过第 8 层进入前半段时，归约方向将反转（从 $\text{GPU}_1$ 归约至负责第 1–8 层的 $\text{GPU}_0$，并释放 $\text{GPU}_1$ 上第 1–8 层的梯度）。

### Slide 73 · ZeRO Stage 2：反向传播完成后的分区梯度留存状态

![Slide 73：ZeRO Stage 2 反向传播结束——两块 GPU 各自仅留存所负责半数层的归约梯度](/assets/slides/21_dl_data_parallel/slide-73.jpg)

- **跨 GPU 切分梯度**（Partitioning gradients across GPUs）。
- **将梯度归约到负责更新对应参数的 GPU 上**（Reduce gradients on GPUs responsible for updating parameters）。
- **图示最终状态**：
  - $\text{GPU}_0$ 仅在左半部分（第 1–8 层）留存金黄色归约梯度，恰好与下方亮绿色的第 1–8 层优化器状态对齐，右半部分梯度空间完全释放；
  - $\text{GPU}_1$ 仅在右半部分（第 9–16 层）留存金黄色归约梯度，恰好与下方亮绿色的第 9–16 层优化器状态对齐，左半部分梯度空间完全释放。
  - 后续的 Adam 更新与 FP16 权重 AllGather 过程与 Stage 1 保持一致，因此通信总量仍维持在 **1×**。

### Slide 74 · ZeRO 渐进式显存优化回顾与过渡至 Stage 3

![Slide 74：再次展示 ZeRO 三阶段显存与通信量对比表，过渡至 Stage 3 参数切分](/assets/slides/21_dl_data_parallel/slide-74.jpg)

本页复现 ZeRO 三阶段对比表，总结 Stage 2 的收益并引出最后一层冗余消除：

- **渐进式显存节省与通信量**（Progressive memory savings and communication volume）：从 Stage 1 的 $2\Psi + 2\Psi + \frac{K\Psi}{N_d}$（31.4 GB）进一步降至 Stage 2 的 $2\Psi + \frac{(2+K)\Psi}{N_d}$（16.6 GB），且通信量仍为 1×。
- **案例重申**：Turing-NLG 17.2B（课件原写作 Turning NLR 17.2B）由 Stage 1 与 Megatron 驱动。
- **引出 Stage 3**：至此，每块 GPU 上唯一仍全量复制的静态状态只剩下蓝色条所代表的 **模型参数**（$2\Psi$），这正是 Stage 3 要切分的对象。

### Slide 75 · ZeRO Stage 3 动机：传统数据并行中各 GPU 持有全量参数

![Slide 75：2 层卷积网络基线数据并行示意——GPU1 与 GPU2 均完整保留 W1 与 W2](/assets/slides/21_dl_data_parallel/slide-75.jpg)

进入 **ZeRO Stage 3：切分参数**（Partitioning Parameters）。本页先以一个包含两层卷积（`Conv1` 与 `Conv2`）的简化模型展示传统数据并行的参数存储方式：

- **在传统数据并行训练中，所有 GPU 在整个训练期间都保存** **全部** **参数**（In data parallel training, all GPUs keep **all** parameters during training；课件用红色加粗加下划线强调 `all`）。
- **图示解析**：
  - 左侧浅蓝框为 `GPU1`，右侧浅绿框为 `GPU2`，两卡处理各自输入图像批次。
  - **前向传播**：两块 GPU 均在本地同时存储参数椭圆 `W1` 与 `W2`，分别喂给 `Conv1` 与 `Conv2` 产出 `Loss`。
  - **反向传播**：两块 GPU 再次使用本地的 `W2` 与 `W1` 执行反向算子 `Conv2'` 与 `Conv1'`，产出各自的梯度 `ΔW2` 与 `ΔW1`。

### Slide 76 · ZeRO Stage 3：跨 GPU 切分模型参数

![Slide 76：ZeRO Stage 3 将模型参数切分存储——GPU1 仅存 W1，GPU2 仅存 W2](/assets/slides/21_dl_data_parallel/slide-76.jpg)

- **在 ZeRO 中，模型参数被跨 GPU 切分**（In ZeRO, model parameters are partitioned across GPUs）。
- **图示变化**：
  - `GPU1` 的显存中仅持久化保存 `Conv1` 的参数 `W1`，**不再常驻保存 `W2`**；
  - `GPU2` 的显存中仅持久化保存 `Conv2` 的参数 `W2`，**不再常驻保存 `W1`**。
  - 参数显存占用直接按 GPU 数量线性切分为 $1 / N_d$。

### Slide 77 · ZeRO Stage 3：前向传播期间按需广播参数

![Slide 77：ZeRO Stage 3 前向传播期间各 GPU 广播自身持有的参数分片（虚线椭圆表示临时接收的远程参数）](/assets/slides/21_dl_data_parallel/slide-77.jpg)

- **在 ZeRO 中，模型参数被跨 GPU 切分**（In ZeRO, model parameters are partitioned across GPUs）。
- **前向传播期间，各 GPU 按需广播自己负责的参数**（GPUs broadcast their parameters during forward；在多卡泛化实现中对应逐层 AllGather）。
- **图示解析**：
  - 执行 `Conv1` 前向时，`GPU1` 将 `W1` 广播给 `GPU2`（图中 `GPU2` 内以**浅橙色虚线椭圆**画出临时获得的 `W1`）；
  - 执行 `Conv2` 前向时，`GPU2` 将 `W2` 广播给 `GPU1`（图中 `GPU1` 内以**浅橙色虚线椭圆**画出临时获得的 `W2`）；
  - 借助临时广播的参数，两块 GPU 均顺利完成 `Conv1` $\rightarrow$ `Conv2` 前向计算并得到各自的 `Loss`。

### Slide 78 · ZeRO Stage 3：参数使用完毕后立即丢弃

![Slide 78：ZeRO Stage 3 前向算子执行完毕后立即丢弃远程广播的参数以释放显存](/assets/slides/21_dl_data_parallel/slide-78.jpg)

- **在 ZeRO 中，模型参数被跨 GPU 切分**（In ZeRO, model parameters are partitioned across GPUs）。
- **临时接收的参数在使用完毕后立即被丢弃**（Parameters are discarded right after use）。
- **图示变化**：前向传播得到 `Loss` 之后，`GPU1` 立即释放临时借用的 `W2`，`GPU2` 立即释放临时借用的 `W1`（虚线椭圆消失），两块 GPU 显存中瞬间恢复为只常驻各自负责的那一份参数分片。

### Slide 79 · ZeRO Stage 3：反向传播期间再次广播参数并归约梯度

![Slide 79：ZeRO Stage 3 反向传播期间再次广播参数以计算局部梯度，随后仅保留归属本卡的梯度](/assets/slides/21_dl_data_parallel/slide-79.jpg)

- **在 ZeRO 中，模型参数被跨 GPU 切分**（In ZeRO, model parameters are partitioned across GPUs）。
- **反向传播期间，各 GPU 再次广播各自的参数**（GPUs broadcast their parameters again during backward）。
- **图示解析**：
  - 反向传播计算 `Conv2'` 时，`GPU2` 再次将 `W2` 广播给 `GPU1`（虚线椭圆 `W2`），两卡产出本地梯度 `ΔW2` 后归约到 `GPU2`（`GPU2` 保留实心椭圆 `ΔW2`，`GPU1` 上的虚线椭圆 `ΔW2` 与临时 `W2` 用完即丢弃）；
  - 反向传播计算 `Conv1'` 时，`GPU1` 再次将 `W1` 广播给 `GPU2`（虚线椭圆 `W1`），两卡产出本地梯度 `ΔW1` 后归约到 `GPU1`（`GPU1` 保留实心椭圆 `ΔW1`，`GPU2` 上的虚线椭圆 `ΔW1` 与临时 `W1` 用完即丢弃）。
- **通信量来源解析**：相比 Stage 1/2（1× 通信量 = 梯度 Reduce-Scatter + 更新后参数 AllGather，共 $2\Psi$），Stage 3 在前向传播期间多了一次参数 AllGather（$+\Psi$），反向传播期间为了再次获取参数也多了一次参数 AllGather（注意更新后的参数不再需要单独的全量 AllGather 留在每卡，故总通信量为前向 AllGather $\Psi$ + 反向 AllGather $\Psi$ + 反向 Reduce-Scatter $\Psi = 3\Psi$），正好是基线 $2\Psi$ 的 **1.5 倍**（1.5×）。

### Slide 80 · ZeRO 三阶段全景总结：64 倍显存压缩与 1.5 倍通信权衡

![Slide 80：ZeRO 三阶段总结表，紫色手绘箭头突出单卡显存从 120GB 降至 1.9GB](/assets/slides/21_dl_data_parallel/slide-80.jpg)

- **ZeRO 包含三个不同的阶段**（ZeRO has three different stages）。
- **渐进式的显存节省与通信量权衡**（Progressive memory savings and communication volume）。
- **图示手绘标注**：在完整的三阶段对比表中，一条醒目的**紫色竖直箭头**从基线的 **120 GB** 直指 Stage 3 的 **1.9 GB**（并在 `1.9GB` 下方画有紫色下划线），直观强调在 $N_d = 64$ 块 GPU 上，ZeRO Stage 3 仅以 **1.5× 通信量** 的温和代价，就将单卡模型状态显存压缩了整整 **64 倍**，彻底打破了数据并行的单卡显存壁垒。

### Slide 81 · 阶段总结：数据并行与 ZeRO 核心知识点

![Slide 81：前半段核心内容总结——数据并行通信架构与 ZeRO 零冗余优化器](/assets/slides/21_dl_data_parallel/slide-81.jpg)

本页对前面 80 页关于数据并行通信与显存优化的核心内容进行阶段性小结（Summary）：

- **数据并行训练**（Data-parallel training）：
  - 参数服务器（Parameter server）
  - 环形 AllReduce（Ring AllReduce）
  - 树形 AllReduce（Tree AllReduce）
  - 蝶形 AllReduce（Butterfly AllReduce）
- **ZeRO：零冗余优化器**（ZeRO: zero redundancy optimizer）

---

## 六、同步训练、异步训练与备份工作节点机制（Slides 82–88）

### Slide 82 · 同步数据并行训练（Synchronous Data Training）

![Slide 82：同步数据并行训练机制与带 Add 汇聚屏障的参数更新架构图](/assets/slides/21_dl_data_parallel/slide-82.jpg)

在数据并行训练中，除了通信拓扑与显存切分之外，**多工作节点之间的同步语义**同样至关重要。本页首先介绍**同步数据训练**（Synchronous Data Training）：

- **所有工作节点**（All workers，例如 CPU、GPU、TPU）：
  - 必须在每一轮迭代中全部完成各自被分配的数据处理任务（Must complete their assigned portion of the data processing for an iteration）。
- **迭代**（Iteration）：
  - 例如梯度下降过程中的一个批次（batch）数据。
- **同步协调机制保障所有模型参数更新都基于以下特性**：
  1. 该轮迭代的**完整数据**（Complete data for that iteration）。
  2. 训练过程具有**确定性**（Training process deterministic）。
  3. 更易于**调试与优化**（Easier to debug and optimize）。
- **右侧架构图（Synchronous Data Parallelism）**：
  - 右侧三个粉色框 `Device A`、`Device B`、`Device C` 各自包含 `model` 与 `input`，从左侧绿色 `Parameter Device(s)` 中的参数存储 `P` 读取同一版本参数，并行计算梯度 `ΔP`；
  - 所有设备的 `ΔP` 全部汇聚至顶部的 `Add` 节点（同步屏障），聚合完成后由 `Client` 触发唯一的 `Update` 操作写回新参数 `P`，再开启下一轮迭代。

### Slide 83 · 同步数据训练的五大核心特征

![Slide 83：同步数据训练的五大特征——一致性、通信开销、容错性、可扩展性与可复现性](/assets/slides/21_dl_data_parallel/slide-83.jpg)

本页从五个工程维度剖析同步数据训练的利弊（绿色文字标注优势，红色文字标注缺陷）：

- **一致性**（Consistency）：模型参数的每一次更新都是在聚合了全部工作节点在各自数据子集上计算出的梯度之后进行的。*这确保了一致且稳定的更新（优势）。*
- **通信开销**（Communication Overhead）：由于所有工作节点都必须在每轮训练迭代结束时同步更新，会带来显著的通信开销。*这会导致部分较快的工作节点产生空闲等待时间，等待其他节点完成计算（劣势）。*
- **容错性**（Fault Tolerance）：相比异步方法，同步方式的容错性较差。*只要有一个工作节点发生故障或显著变慢，就会导致整个训练过程停滞或被严重拖慢（劣势）。*
- **可扩展性**（Scalability）：尽管同步训练可以扩展到大量工作节点，但其整体效率会受制于最慢的那个工作节点（即落后者 / Straggler），*从而限制了可扩展性（劣势）。*
- **可复现性**（Reproducibility）：与异步训练相比，同步训练通常能提供更好的结果可复现性。*只要初始条件相同，不同运行之间的参数更新顺序与方式是完全一致的（优势）。*

### Slide 84 · 异步数据并行训练（Asynchronous Data Training）

![Slide 84：异步数据并行训练机制与无同步屏障的独立 Update 架构图](/assets/slides/21_dl_data_parallel/slide-84.jpg)

为克服同步屏障带来的空闲等待与拖尾延迟问题，本页介绍**异步数据训练**（Asynchronous Data Training）：

- **独立更新机制**：多个工作节点（如 CPU、GPU、TPU）彼此独立地更新模型参数，**无需等待其他工作节点完成更新**（update the model's parameters independently without waiting for other workers to complete their updates）。
- **适用场景**：带来更灵活且通常更快的训练吞吐，尤其适合**异构计算环境**（heterogeneous computing environments），即不同工作节点之间计算速度存在明显差异的场景。
- **右侧架构图（Asynchronous Data Parallelism）**：
  - 绿色 `Parameter Device(s)` 内部不再有统一的 `Add` 汇聚节点，而是为 `Device A`、`Device B`、`Device C` 分别配置了独立的 `Client 1 / 2 / 3` 与独立的 `Update` 通道；
  - 每个设备计算完本地 `ΔP` 后立即通过各自通道异步更新共享参数 `P`，随后直接拉取当前最新的 `P` 进入下一轮计算。

### Slide 85 · 异步数据训练的五大核心特征

![Slide 85：异步数据训练的五大特征——独立性、陈旧性、效率、可扩展性与容错性](/assets/slides/21_dl_data_parallel/slide-85.jpg)

本页以五张特征卡片系统对比异步数据训练的优势（绿色高亮）与核心隐患（红色高亮）：

- **独立性**（Independence）：工作节点一处理完分配给自己的数据就立刻更新模型参数，无需等待其他节点。*这能够带来更高的计算资源利用率（优势）。*
- **梯度陈旧性**（Staleness）：由于其他工作节点在并发期间持续进行独立更新，当某个工作节点完成计算并准备应用其梯度时，它在计算开始时所读取的模型参数**可能已经过时或“陈旧”**（become outdated / "stale"，核心劣势，容易引入梯度噪声甚至影响收敛精度）。
- **效率**（Efficiency）：由于减少了等待所有节点同步的空闲时间，异步训练可以带来*更快的训练速度*；在节点计算性能差异较大的环境中，也能*有效利用算力资源（优势）。*
- **可扩展性**（Scalability）：*能够很好地扩展至大规模工作节点*，因为增加更多工作节点不会引入额外的全局同步屏障开销（优势）。
- **容错性**（Fault Tolerance）：训练过程具备更强的容错能力，因为*单个工作节点的故障不会导致整个训练过程停摆*，其余工作节点仍可继续更新模型（优势）。

### Slide 86 · TensorFlow 方案：带备份工作节点的同步训练

![Slide 86：TensorFlow 备份工作节点机制及异步、同步与带备份同步三种时间线对比图](/assets/slides/21_dl_data_parallel/slide-86.jpg)

如何在享受**同步训练高收敛稳定性**的同时，避免**慢节点（Straggler）拖垮整体进度**？TensorFlow（Chen et al., 2016）提出了一种巧妙的折中方案——**带备份工作节点的同步训练**（Synchronous Training with Backup Workers）：

- **三步机制**：
  1. 每轮更新需要来自 $m$ 个工作节点的梯度（Need gradients from $m$ workers）。
  2. 实际启动 $n$ 个（$n > m$）工作节点并行计算（Launch $n$ ($n > m$) workers）。
  3. 仅接收这 $n$ 个节点中**最先完成的 $m$ 个工作节点**的梯度，立即完成同步更新并丢弃落后者的延迟结果（Accept gradients from the first $m$ of $n$ workers）。
- **中间时间线对比图**（PS 为参数服务器，方块颜色表示参数版本）：
  - **(a) 异步复制**（Asynchronous replication，Worker 1 与 Worker 2）：两节点完成时间错开，各自立即推送更新到 PS，导致节点持续基于不同版本（红、橙、黄、青、蓝、紫）的陈旧参数计算。
  - **(b) 同步复制**（Synchronous replication，Worker 1 与 Worker 2）：每一步必须等较慢的节点完成后 PS 才执行一次同步更新（同一步内颜色严格一致：红、青、紫），较快节点存在明显的空白等待空闲期。
  - **(c) 带备份工作节点的同步复制**（Synchronous w/ backup worker，取 $m = 2, n = 3$，含 Worker 1、2、3）：
    - 第 1 步（红）：Worker 1 与 Worker 3 最先完成，PS 立即更新，落后的 Worker 2（浅粉虚线框）被直接丢弃；
    - 第 2 步（青）：Worker 1 与 Worker 2 最先完成，落后的 Worker 3（浅青虚线框）被丢弃；
    - 第 3 步（紫）：Worker 2 与 Worker 3 最先完成，落后的 Worker 1（浅紫虚线框）被丢弃。
    - 既完全消除了陈旧梯度，又大幅缩短了每步等待时间！
- **为什么这种方法在数学上是成立的？**（Why this works?）
  - **机器学习内在性质**（ML Property）：**随机梯度下降（SGD）在每一步本来就是随机采样训练数据的！**（SGD samples training data randomly at each step!）因此，只要有任意最先完成的 $m$ 份独立随机批次到达，其聚合梯度在统计意义上就等价于一个有效的同步小批量梯度估计。

### Slide 87 · 备份工作节点的运行机制（额外节点、提前完成、动态替换）

![Slide 87：TensorFlow 备份工作节点的三大运行机制卡片](/assets/slides/21_dl_data_parallel/slide-87.jpg)

本页以三张卡片详细归纳带备份工作节点同步训练的三大运行机制：

- **额外工作节点**（Additional Workers）：除了单轮训练迭代所需的主工作节点集合（primary set）之外，系统还会给额外配置的“备份”工作节点（backup workers）同步分配计算任务。
- **提前完成**（Early Completion）：一旦达到所需的最小工作节点数量（主集合大小 $m$），训练步便立即推进更新，无需等待所有 $n$ 个节点全部完成。最先完成的一批节点（其中可能包含备份工作节点）共同贡献本轮迭代的模型更新。
- **动态调整**（Dynamic Adjustment）：如果某些备份工作节点比部分主工作节点更早完成任务，它们就能动态顶替进入本轮迭代的活跃工作节点池，从而高效地替代慢节点（stragglers）。

### Slide 88 · 备份工作节点的核心优势（降低空闲、扩展性、容错性）

![Slide 88：TensorFlow 备份工作节点的三大工程收益——减少空闲等待、提升扩展性与增强容错](/assets/slides/21_dl_data_parallel/slide-88.jpg)

本页以三张卡片总结带备份工作节点同步训练带来的三大系统收益：

- **减少空闲时间**（Reduced Idle Time）：由于不再被动等待最慢的工作节点，整体训练进程能够显著加速，大幅压缩了较快工作节点的同步空闲时间。
- **可扩展性**（Scalability）：该方法使训练系统能够通过增加计算资源更高效地扩展集群规模，不再受限于整个集群中表现最慢的单一木桶短板（slowest component）。
- **容错性**（Fault Tolerance）：引入备份工作节点显著增强了系统的容错能力——即便某个主工作节点发生故障，也不会明显拖延训练进度，备份工作节点会无缝接替其位置。
