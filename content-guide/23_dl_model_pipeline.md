如果说 [Lecture 21：深度学习数据并行](../21_dl_data_parallel/) 解决的是“如何用多张 GPU 分摊海量训练数据”的吞吐扩展问题，那么 **Lecture 23（模型并行与流水线并行，Zhihao Jia）** 直面的则是超大规模神经网络训练中更加刚性的第一道物理红线——**单卡显存容量墙**与**集群分级互连带宽鸿沟**。当一个千亿参数模型的静态权重与优化器状态远远超过单张 GPU 的 HBM 上限时，纯数据并行连单步前向都无法启动。本精学导读基于 CMU 15-418/618 官方讲义，从单线性层通信代数边界、CNN 混合并行直觉出发，严格推导 Megatron-LM 列并行与行并行配对的矩阵分块与共轭反向算子，系统剖析 GPipe、同步 1F1B、异步 PipeDream 与交错 1F1B 的气泡与激活显存博弈，最终将 **3D 混合并行**（$\text{TP} \times \text{PP} \times \text{DP}$）精准映射到现代多机多卡的 NVLink 与 InfiniBand 物理网络拓扑上。

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">维度 1 · 显存墙与张量切分边界</div>
    <p>量化混合精度 $16\text{ B/param}$ 静态显存墙；从单线性层 $y = Wx$ 推导 DP 与两种 TP 的通信量公式，得出临界批次阈值 $B &lt; C_{\text{out}}$ 与 $B &lt; C_{\text{in}}$，解释 CNN 混合并行本质。</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">维度 2 · Megatron-LM 代数配对</div>
    <p>证明 MLP 列并行接行并行如何将中间 $[B, 4H]$ 激活锁死在本地，推导共轭通信算子对 $(f, g)$ 与 PyTorch Autograd 代码，并将同构结构推广至多头自注意力跨头并行。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">维度 3 · 流水线气泡与显存博弈</div>
    <p>区分气泡开销比 $\frac{p-1}{m}$ 与墙钟气泡占比 $\frac{p-1}{m+p-1}$；借甘特图对比 GPipe 的 $O(m)$ 显存死结、同步 1F1B 的 $O(p)$ 解耦与 Interleaved 1F1B 的 $v\times$ 气泡压缩。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">维度 4 · 3D 并行与物理拓扑映射</div>
    <p>遵循“高频阻塞通信贴近最高带宽互连”的体系结构铁律，将 TP 绑定节点内 NVLink/NVSwitch、PP 映射跨机 P2P IB、DP 铺满跨机 Fat-Tree 集合网络。</p>
  </div>
</div>

---

## 一、核心脉络与第一性原理直觉

### 1.1 为什么单靠数据并行必然撞上“显存墙”？

回顾 [Lecture 21：深度学习数据并行](../21_dl_data_parallel/)（Slides 2–3），数据并行（Data Parallelism, DP）在每次迭代中严格执行三步：① 将全局小批量（Mini-batch）切分至 $N$ 张 GPU；② 每张 GPU 持有完整模型副本并独立计算局部梯度 $\nabla L_j(w_i)$；③ 跨卡聚合梯度并同步更新参数：

$$
w_i \leftarrow w_i - \gamma \nabla L(w_i) = w_i - \frac{\gamma}{n} \sum_{j=1}^{n} \nabla L_j(w_i)
$$

数据并行最大的工程优势在于**前向传播与反向传播全程零跨卡通信**，仅在迭代末尾通过一次 AllReduce 同步参数梯度（且可与反向计算高度重叠）。然而，其硬伤同样致命——**每张 GPU 必须独立容纳整个模型的全部参数、梯度与优化器状态**。

以参数量 $\Phi = 70\text{B}$（$7 \times 10^{10}$）的现代大语言模型为例，采用工业界标准的混合精度训练（BF16/FP16 前向与反向 + FP32 Adam 主权重与一/二阶动量），仅**不含任何中间激活值**的静态显存需求如下：

| 静态显存组件 | 存储精度 | 每参数字节数 | 70B 模型总静态显存 | 80 GB H100 单卡容忍度 |
| :--- | :---: | :---: | :---: | :---: |
| 模型权重（Model Weights） | BF16 / FP16 | $2\text{ B}$ | $140\text{ GB}$ | 仅权重已超单卡 $1.75\times$ |
| 权重梯度（Gradients） | BF16 / FP16 | $2\text{ B}$ | $140\text{ GB}$ | 累加至 $280\text{ GB}$ |
| Adam 主权重副本（Master Weights） | FP32 | $4\text{ B}$ | $280\text{ GB}$ | 累加至 $560\text{ GB}$ |
| Adam 一阶与二阶动量（$m, v$） | FP32 $\times 2$ | $8\text{ B}$ | $560\text{ GB}$ | 累加至 $1120\text{ GB}$ |
| **静态模型状态总计（不含激活值）** | — | **$16\text{ B}$** | **$1120\text{ GB}$（$1.12\text{ TB}$）** | **超出单卡容量 $14\times$** |

即便采用配备 80 GB HBM3 显存的 NVIDIA H100，仅静态状态就达到单卡容量的 **14 倍**，再加上长序列训练中动辄数百 GB 的前向中间激活张量，纯数据并行彻底失效。唯一的物理出路就是**将模型状态本身切分到多张 GPU 上**——这正是模型并行（Model Parallelism）的出发点。

### 1.2 从跨算子图切分到设备放置（Device Placement）困境

最直观的模型并行思路（Slide 4）是**算子级/子图级切分**：将神经网络的计算图（Directed Acyclic Graph, DAG）划分为若干互不相交的子图，分别部署到不同 GPU 上。

![模型并行基本切分机制：将神经网络计算图划分为互不相交的子图部署到不同 GPU，跨卡仅传输边界中间结果而无需全局同步参数梯度](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s04.png)

与数据并行形成鲜明镜像对比的是：
- **消除参数梯度全局同步**：由于每个权重参数只归属于唯一一张 GPU，该卡算完本地参数的梯度即可直接更新，无需跨卡 AllReduce 参数梯度；
- **引入跨卡中间结果传输**：只要计算图存在跨设备边，前向传播必须把边界激活值发送到下游 GPU，反向传播必须把对应的激活梯度传回上游 GPU。

<div class="intuition-box" markdown="1">
<div class="box-label">第一性原理直觉 · 为什么通用图的自动设备放置极其困难（Slides 5–6）？</div>

如果模型只有一条单链，切分似乎很直观；但真实的深度神经网络（如带多步时间展开与残差跳跃连接的 RNN、多分支 Inception CNN）包含数百上千个异构算子与错综复杂的张量依赖边。人工决定“哪个算子放哪张卡”本质上是一个带硬件通信代价与显存约束的 **NP-Hard 图划分与调度问题**：
- 切分过碎会导致跨卡同步点暴增、通信吞吐压垮计算；
- 切分不均会导致某张 GPU 成为掉队者（Straggler），其余 GPU 长期空转；
- 算子间存在严格数据依赖，若缺乏精细并发编排，多卡系统会退化为昂贵的串行执行机。

为此，Mirhoseini 等人提出 **ColocRL**（*Device Placement Optimization with Reinforcement Learning*, ICML '17，Slide 6）：用一个强化学习智能体（Seq2Seq/LSTM 策略网络）读取计算图特征、输出每个算子的设备放置方案，将其部署到真实并行机器上实测端到端运行时间，再以运行时间的负值作为奖励信号反向更新策略网络，实现“**用机器学习优化机器学习系统的设备放置**”。然而，面向千亿级规则堆叠的大模型，工程上远比黑盒 RL 放置更强大、更可控的范式是结构化的**层内张量模型并行**（Tensor Model Parallelism, TP）与**层间流水线模型并行**（Pipeline Model Parallelism, PP）。
</div>

### 1.3 全章系统栈定位与并行范式知识图谱

本讲绝非孤立的深度学习框架用法，而是 CMU 15-418 全课程核心体系结构原理在万卡 AI 集群上的终极合流：

```text
[L05 GPU 微架构]        微批次 b 过小 → GEMM 维度缩水 → SM 占用率与 Tensor Core 算术强度崩塌
         │
[L08 通信-计算比]       DP 通信 ∝ 参数量 (C_out·C_in)  vs.  TP 通信 ∝ 激活量 (B·C_in 或 B·C_out)
         │
[L09 并行可扩展性]      流水线气泡 (p-1)/(m+p-1) 本质是强扩展下的串行填充/排空关键路径开销
         │
[L15 集群互连网络]      节点内 NVLink/NVSwitch (900 GB/s)  vs.  跨节点 InfiniBand (50 GB/s)
         │
         ▼
[L23 模型与流水线并行]  突破单卡 HBM 容量墙的三大正交维度协同
                        ├─ 层内张量并行 (TP)：切分单个算子内部矩阵 → 极高频阻塞集合通信 → 锁死节点内 NVLink
                        ├─ 层间流水线并行 (PP)：按深度切分网络层 + 微批次流水 → 低带宽 P2P 通信 → 跨节点 IB
                        └─ 数据并行 (DP / ZeRO)：复制完整 2D 模型切片分摊批次 → 迭代末可重叠同步 → 跨机 Fat-Tree
```

---

## 二、张量模型并行（TP）的代数原理与通信代价边界

与“把不同算子放不同卡”的跨算子模型并行不同，**张量模型并行**（Tensor Model Parallelism, TP，Slide 8）将**单个算子（例如单个线性层矩阵乘法）内部的参数张量切分到多张 GPU 上协同计算**。

### 2.1 单线性层的三种切分方式与符号约定桥接

考虑单个线性层（全连接层）的矩阵乘法。为同时严格对齐课件 Slides 8–13 与 Megatron-LM 论文（Slide 29），务必先厘清两处常见的矩阵转置惯例差异——这是初学者最容易踩坑的概念混淆点：

- **课件 Slides 8–12 惯例（列向量批次形式）**：记 $y = W x$，其中权重矩阵 $W \in \mathbb{R}^{C_{\text{out}} \times C_{\text{in}}}$，输入激活 $x \in \mathbb{R}^{C_{\text{in}} \times B}$，输出激活 $y \in \mathbb{R}^{C_{\text{out}} \times B}$，$B$ 为批次样本数（对 Transformer 而言为微批次总 Token 数 $B = b \cdot s$）。
  - **输出切分**（Partition Output）：沿 $C_{\text{out}}$ 维度切分 $W$（即把 $W$ 按行拆分为 $W_1, W_2 \in \mathbb{R}^{(C_{\text{out}}/2)\times C_{\text{in}}}$），每张 GPU 持有完整 $x$，分别算出输出通道的一半 $y_1 = W_1 x,\; y_2 = W_2 x$，最终输出为拼接 $y = [y_1; y_2]$。
  - **输出归约**（Reduce Output）：沿 $C_{\text{in}}$ 维度同时切分 $x$ 与 $W$（$x = [x_1; x_2]$，$W = [W_1, W_2]$），每张 GPU 仅用局部输入与局部权重算出部分和 $y_1 = W_1 x_1,\; y_2 = W_2 x_2$，再跨卡求和归约得到完整输出 $y = y_1 + y_2$。
- **Megatron-LM / Slide 29 惯例（行向量批次形式）**：记 $Y = X A$，其中输入 $X \in \mathbb{R}^{B \times C_{\text{in}}}$，权重 $A \in \mathbb{R}^{C_{\text{in}} \times C_{\text{out}}}$，输出 $Y \in \mathbb{R}^{B \times C_{\text{out}}}$。此时：
  - **输出切分**（切分 $C_{\text{out}}$）恰好对应把权重 $A$ **按列切分**（$A = [A_1, A_2]$），因此 Megatron-LM 称之为**列并行**（Column-Parallel）；
  - **输出归约**（切分 $C_{\text{in}}$）恰好对应把权重 $B_{\text{mat}}$ **按行切分**（$B_{\text{mat}} = [B_1; B_2]$），因此 Megatron-LM 称之为**行并行**（Row-Parallel）。

> **防错铁律**：切勿死背“按行还是按列”，而要永远锚定**物理维度语义**——切分**输出特征维度 $C_{\text{out}}$** 对应 Megatron 列并行（Partition Output）；切分**归约特征维度 $C_{\text{in}}$** 对应 Megatron 行并行（Reduce Output）。

### 2.2 一般 $P$ 卡 Ring 集合通信量与双卡课件口径严格对齐

在 $P$ 张 GPU 组成的环形互连上，使用带宽最优的 **Ring 集合通信算法**（与 [Lecture 21](../21_dl_data_parallel/) 一致），对总元素数为 $N$ 的张量而言，每张卡的发送量（等于接收量）严格为：
- **Ring AllGather / Ring ReduceScatter**：单卡传输量 $= \frac{P - 1}{P} N$；
- **Ring AllReduce**（等价于 1 次 ReduceScatter + 1 次 AllGather）：单卡传输量 $= 2\frac{P - 1}{P} N$。

将 $P = 2$ 代入上述公式，$\frac{P-1}{P} = \frac{1}{2}$：
- 双卡执行一次 AllGather 或 ReduceScatter，每卡发 $\frac{1}{2} N$，两卡全系统总传输量 $= 2 \times \frac{1}{2} N = N$；
- 双卡执行一次 AllReduce，每卡发 $N$，两卡全系统总传输量 $= 2 \times N = 2 N$。

把这一精确公式代入 Slides 9–12 的线性层 $y = W x$，我们即可将课件上的双卡通信数字与一般 $P$ 卡分布式系统公式无缝统一起来：

| 并行策略 | 切分维度 | 前向传播通信 | 反向传播通信 | 梯度同步通信 | 双卡总通信量（Slides 9–12） | $P$ 卡单卡总通信量 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **数据并行（DP）** | 切分批次 $B$ | $0$ | $0$ | AllReduce($\nabla W$) | $2\, C_{\text{out}} C_{\text{in}}$ | $2\frac{P-1}{P} C_{\text{out}} C_{\text{in}}$ |
| **张量并行：输出切分**（Partition Output） | 切分 $C_{\text{out}}$ | AllGather($x$) | ReduceScatter($\nabla x$) | $0$ | 前向 $B C_{\text{in}}$ + 反向 $B C_{\text{in}} = 2\, B C_{\text{in}}$ | $2\frac{P-1}{P} B C_{\text{in}}$ |
| **张量并行：输出归约**（Reduce Output） | 切分 $C_{\text{in}}$ | AllReduce($y$) | $0$ | $0$ | 前向 $2\, B C_{\text{out}}$ + 反向 $0 = 2\, B C_{\text{out}}$ | $2\frac{P-1}{P} B C_{\text{out}}$ |

<div class="formula-card" markdown="1">
<div class="box-label">核心边界推导 · 为什么“前一层是 DP”与“前一层已复制”总通信量完全相等？</div>

仔细审视 Slides 10–11 中**张量并行**（输出切分）的注释：“*Assume each GPU has part of the input, e.g., previous layer uses data parallelism*”。在两种不同的前置假设下，通信分布位置不同，但总通信量守恒：
1. **情景 A（前一层采用 DP，每卡起初仅持有 $B/P$ 份输入 $x$，即 Slides 10–11）**：
   - **前向**：每张卡需要完整 $x$ 才能计算 $y_k = W_k x$，故先执行 `AllGather(x)`，单卡传输 $\frac{P-1}{P} B C_{\text{in}}$；
   - **反向**：每张卡基于局部 $\frac{\partial L}{\partial y_k}$ 算出对完整输入的部分梯度 $\frac{\partial L}{\partial x_k} = W_k^T \frac{\partial L}{\partial y_k}$；由于前一层是 DP，每张卡只需拿回自己那 $B/P$ 份样本的总梯度 $\frac{\partial L}{\partial x} = \sum_{k=1}^P \frac{\partial L}{\partial x_k}$，故执行 `ReduceScatter`($\nabla x$)，单卡再传输 $\frac{P-1}{P} B C_{\text{in}}$。
   - **合计**：单卡总传输量 $= \frac{P-1}{P} B C_{\text{in}} + \frac{P-1}{P} B C_{\text{in}} = \mathbf{2\frac{P-1}{P} B C_{\text{in}}}$。
2. **情景 B（前一层输出已在各卡完整复制，如 Megatron-LM 第一层）**：
   - **前向**：各卡已有完整 $x$，前向通信为 **$0$**；
   - **反向**：前一层各卡都需要完整的总输入梯度 $\frac{\partial L}{\partial x} = \sum_{k=1}^P \frac{\partial L}{\partial x_k}$，故必须执行一次完整 `AllReduce`($\nabla x$)，单卡传输量 $= \mathbf{2\frac{P-1}{P} B C_{\text{in}}}$！
3. **情景 C（张量并行：输出归约，Slide 12）**：
   - **前向**：各卡算出部分输出 $y_k = W_k x_k$ 后执行 `AllReduce(y)`，单卡传输 $2\frac{P-1}{P} B C_{\text{out}}$；
   - **反向**：因各卡均持有完整 $y$ 及其下游梯度 $\frac{\partial L}{\partial y}$，且 $\frac{\partial (y_1 + \dots + y_P)}{\partial y_k} = I$，每张卡本地直接计算 $\frac{\partial L}{\partial x_k} = W_k^T \frac{\partial L}{\partial y}$ 与 $\frac{\partial L}{\partial W_k} = \frac{\partial L}{\partial y} x_k^T$，**反向通信严格为 $0$**！
</div>

### 2.3 临界批次阈值 $B_{\text{crit}}$ 与 CNN 混合并行量化剖析

将上表三种策略的 $P$ 卡单卡通信量直接相比，共同因子 $2\frac{P-1}{P}$ 全部消去（Slide 13），立得决定线性层并行策略的**通信临界不等式**：

$$
\text{TP（输出切分）通信量} < \text{DP 通信量} \iff B \cdot C_{\text{in}} < C_{\text{out}} \cdot C_{\text{in}} \iff B < C_{\text{out}}
$$

$$
\text{TP（输出归约）通信量} < \text{DP 通信量} \iff B \cdot C_{\text{out}} < C_{\text{out}} \cdot C_{\text{in}} \iff B < C_{\text{in}}
$$

同时，在两种 TP 内部比较：当 $C_{\text{in}} < C_{\text{out}}$（升维投影层）时，**输出切分**通信更少；当 $C_{\text{out}} < C_{\text{in}}$（降维投影层）时，**输出归约**通信更少。

这一简洁的代数判据直接解开了经典 **CNN 混合并行**（Krizhevsky, *One Weird Trick for Parallelizing Convolutional Neural Networks*, 2014；Slides 14–18）背后的第一性原理：

![卷积神经网络广泛应用于分类、检索、检测、分割、自动驾驶与图像合成，其网络主体由高计算低参数的卷积层与低计算高参数的全连接层组成](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s14.png)

| 网络层级 | 计算量占比（FLOPs） | 参数量占比 | 中间激活体积 | 有效批次 $B_{\text{eff}}$ vs 通道宽度 $C$ | 最优并行策略 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **卷积层（Conv Layers）** | **$90\%\text{--}95\%$** | 仅约 **$5\%$** | **极大**（包含空间尺寸 $H \times W$） | $B_{\text{eff}} = B \cdot H_{\text{out}} \cdot W_{\text{out}} \gg C_{\text{in}}, C_{\text{out}}$ | **数据并行（DP）**（同步少量卷积核梯度极便宜） |
| **全连接层（FC Layers）** | 仅 **$5\%\text{--}10\%$** | 高达 **$95\%$** | **极小**（空间维已展平为 $1\times 1$） | $B \ll C_{\text{in}}, C_{\text{out}}$（如 $B=256$ vs $C=4096\text{--}25088$） | **张量模型并行（TP）**（传小激活远省于传巨量参数梯度） |

以经典 VGG-16 为例，整个网络 13 层卷积核参数合计仅约 14.7M，但第一个全连接层 `fc6`（$25088 \to 4096$）单层权重就高达 102.7M；若对卷积层用 TP，跨卡搬运高分辨率特征图的流量将比同步卷积核梯度高出两个数量级；反之，若对 `fc6/fc7` 用 DP，同步上亿参数梯度的开销又远超传输 $B \times 4096$ 的激活值。因此，**“卷积层用 DP + 过渡边界执行 AllGather/ReduceScatter + 全连接层用 TP”**（Slides 10–11 与 17–18 的精确闭合）实现了两类算子的通信全局最优。

---

## 三、Megatron-LM：Transformer 的列并行与行并行配对剖析

现代大语言模型的核心构件是 Transformer 层（Slides 27–28），每一层由**多头自注意力模块**（Multi-Head Self-Attention, MHA）与**双层前馈网络**（MLP / FFN）串接而成。如果对 Transformer 内的每一个线性层机械地重复使用同一种张量并行，每层内部将爆发海量冗余通信。**Megatron-LM**（Shoeybi et al., Slides 29–34）的精妙之处在于利用分块矩阵代数的天然契合性，把两层线性变换配对成“**列并行 $\to$ 行并行**”组合，将整个模块的跨卡同步压至理论下限。

### 3.1 MLP 块分块矩阵乘法证明与“为什么必须切换切分维度？”

采用 Slide 29 与 Megatron-LM 论文的行向量记法：设输入激活矩阵 $X \in \mathbb{R}^{B \times H}$（$B = b \cdot s$ 为当前微批次的 Token 总数，$H$ 为隐藏层维度），第一层升维权重 $A \in \mathbb{R}^{H \times 4H}$，第二层降维权重 $W_B \in \mathbb{R}^{4H \times H}$（Slide 29 简记为 $B$，此处为避免与批次 $B$ 混淆写作 $W_B$）。完整 MLP 的前向公式为：

$$
Y = \text{GeLU}(X A), \qquad Z = \text{Dropout}(Y W_B)
$$

Slide 29 抛出了一个直击灵魂的问题：**“Why switch?”**——为什么第一层必须用**输出切分（列并行）**，而第二层必须切换为**输出归约（行并行）**？

<div class="formula-card" markdown="1">
<div class="box-label">严格代数证明 · 列并行 + 行并行零中间通信配对（以 $P = 2$ 为例，可任意推广至 $P$ 卡）</div>

**第一步（第一层列并行，按输出维度 $4H$ 切分 $A$）**：将 $A$ 沿列等分为 $A = \begin{bmatrix} A_1 & A_2 \end{bmatrix}$，其中 $A_1, A_2 \in \mathbb{R}^{H \times 2H}$。两张 GPU 均持有完整输入 $X$，各自在本地计算局部升维输出并紧接逐元素 $\text{GeLU}$：

$$
Y = \text{GeLU}\!\left(X \begin{bmatrix} A_1 & A_2 \end{bmatrix}\right) = \text{GeLU}\!\left(\begin{bmatrix} X A_1 & X A_2 \end{bmatrix}\right) = \begin{bmatrix} \underbrace{\text{GeLU}(X A_1)}_{Y_1 \text{（驻留 GPU 1）}} & \underbrace{\text{GeLU}(X A_2)}_{Y_2 \text{（驻留 GPU 2）}} \end{bmatrix}
$$

**充要条件检查**：上式最后一步等号成立，**当且仅当 $\text{GeLU}(\cdot)$ 是纯逐元素（Elementwise）非线性算子**，不产生跨通道的数据依赖。此时，尺寸最大（$[B, 4H]$）的隐藏层中间激活天然按列切分驻留在各自 GPU 显存中，**前两层之间零通信**！

**第二步（第二层行并行，按归约维度 $4H$ 切分 $W_B$）**：将 $W_B$ 沿行等分为 $W_B = \begin{bmatrix} W_{B,1} \\ W_{B,2} \end{bmatrix}$，其中 $W_{B,1}, W_{B,2} \in \mathbb{R}^{2H \times H}$。依据分块矩阵乘法展开：

$$
Y W_B = \begin{bmatrix} Y_1 & Y_2 \end{bmatrix} \begin{bmatrix} W_{B,1} \\ W_{B,2} \end{bmatrix} = \underbrace{Y_1 W_{B,1}}_{Z_1 \text{（GPU 1 本地算）}} + \underbrace{Y_2 W_{B,2}}_{Z_2 \text{（GPU 2 本地算）}}
$$

两张 GPU 在本地算出尺寸仅为 $[B, H]$ 的部分输出 $Z_1, Z_2$ 后，仅需执行**唯一一次 AllReduce（Sum）**，即可在两卡同时获得完整的最终输出 $Z = Z_1 + Z_2$，随后在各卡使用相同随机种子同步执行残差连接前的 Dropout。

**回答 “Why switch?” 的定量结论**：
- 若两层都用列并行，第一层结束后必须对宽达 **$4H$** 的中间激活 $Y$ 执行一次 AllGather 才能喂给第二层，额外多搬运 $4\times$ 宽度的激活张量；
- 切换为“列并行 $\to$ 行并行”后，宽达 $4H$ 的中间张量**永远不离开单卡 HBM**，跨卡通信不仅次数减半，而且唯一一次 AllReduce 只作用在窄 $4\times$ 的 $[B, H]$ 输出张量上！
</div>

### 3.2 共轭通信算子对 $(f, g)$ 推导与 PyTorch Autograd 代码剖析

前向传播只需 1 次 AllReduce，那么反向传播呢？Megatron-LM 通过定义一对数学上互为**共轭**（Conjugate）的自定义通信算子 $(f, g)$，在反向传播中也仅需 **1 次 AllReduce**：

- **入口算子 $f$（置于列并行层之前）**：
  - **前向**：恒等映射（Identity / No-op），零通信——因为上一残差块输出 $X$ 已在所有 TP 卡上保持完整一致；
  - **反向**：执行 **AllReduce（Sum）**。因为前向中 $X$ 被逻辑复制并扇出（Fan-out）给了 $P$ 个并行的列切分分支，由多元微积分链式法则，回传给上一层的总激活梯度必须累加所有分支的局部贡献：
    $$
    \frac{\partial L}{\partial X} = \sum_{k=1}^{P} \frac{\partial L}{\partial X_k} = \sum_{k=1}^{P} \left(\frac{\partial L}{\partial Y_k} \odot \text{GeLU}'(X A_k)\right) A_k^T
    $$
- **出口算子 $g$（置于行并行层之后）**：
  - **前向**：执行 **AllReduce（Sum）**，完成 $Z = \sum_{k=1}^{P} Z_k$；
  - **反向**：恒等映射（Identity / No-op），零通信——因为后续损失对 $Z$ 的梯度 $\frac{\partial L}{\partial Z}$ 在各卡完全一致，而加法求导满足 $\frac{\partial (\sum_j Z_j)}{\partial Z_k} = I$，每张 GPU 本地直接令 $\frac{\partial L}{\partial Z_k} = \frac{\partial L}{\partial Z}$，随后在本地独立算完 $\frac{\partial L}{\partial W_{B,k}} = Y_k^T \frac{\partial L}{\partial Z}$、$\frac{\partial L}{\partial Y_k} = \frac{\partial L}{\partial Z} W_{B,k}^T$ 与 $\frac{\partial L}{\partial A_k}$，全程零跨卡通信直到抵达入口 $f$！

下面是 Megatron-LM 核心共轭算子 $(f, g)$ 与 MLP 前向路径的精简 PyTorch Autograd 实现剖析：

```python
import torch
import torch.distributed as dist

class _CopyToModelParallelRegion(torch.autograd.Function):
    """共轭算子 f：前向恒等映射（0 通信），反向执行 AllReduce 汇总局部输入梯度"""
    @staticmethod
    def forward(ctx, input_, tp_group):
        ctx.tp_group = tp_group
        return input_

    @staticmethod
    def backward(ctx, grad_output):
        # 避免原地改写破坏外部 autograd 视图，先 clone 再跨 TP 组求和
        grad_input = grad_output.clone()
        dist.all_reduce(grad_input, op=dist.ReduceOp.SUM, group=ctx.tp_group)
        return grad_input, None

class _ReduceFromModelParallelRegion(torch.autograd.Function):
    """共轭算子 g：前向执行 AllReduce 归约部分输出，反向恒等映射（0 通信）"""
    @staticmethod
    def forward(ctx, input_, tp_group):
        output = input_.clone()
        dist.all_reduce(output, op=dist.ReduceOp.SUM, group=tp_group)
        return output

    @staticmethod
    def backward(ctx, grad_output):
        return grad_output, None

def megatron_mlp_forward(x, A_col_shard, B_row_shard, tp_group):
    """
    x:           [B, H]          (完整复制输入)
    A_col_shard: [H, 4H / TP]    (列切分权重分片)
    B_row_shard: [4H / TP, H]    (行切分权重分片)
    """
    # 1. 入口算子 f：前向零通信，反向自动触发对 dL/dX 的 AllReduce
    x_mp = _CopyToModelParallelRegion.apply(x, tp_group)
    # 2. 列并行 GEMM + 逐元素 GeLU（完全本地计算，中间 [B, 4H/TP] 不跨卡）
    y_shard = torch.nn.functional.gelu(torch.matmul(x_mp, A_col_shard))
    # 3. 行并行 GEMM（本地产生 [B, H] 部分和）
    z_partial = torch.matmul(y_shard, B_row_shard)
    # 4. 出口算子 g：前向执行一次 AllReduce，反向零通信
    z = _ReduceFromModelParallelRegion.apply(z_partial, tp_group)
    return z
```

<div class="callout" markdown="1">

**工业演进 · 序列并行**（Sequence Parallelism, Megatron-LM v3）：在标准 Megatron TP 中，虽然 GEMM 区域的权重与激活已被切分为 $1/\text{TP}$，但处于 `g` 与 `f` 之间的 LayerNorm、Dropout 与残差连接依然在每张卡上重复存储完整的 $[B, H]$ 激活张量。利用集合通信恒等式 $\text{AllReduce} \equiv \text{ReduceScatter} + \text{AllGather}$，Megatron-LM v3 将算子 $g$ 拆分为沿序列维度 $s$ 切分的 **ReduceScatter**，使 LayerNorm 与 Dropout 在各卡仅保存和计算 $1/\text{TP}$ 长度的序列，进入下一个列并行线性层前再通过 **AllGather**（替代 $f$）恢复完整序列。由于 ReduceScatter 与 AllGather 通信量之和**严格等于**原 AllReduce，该优化以**零额外通信开销**彻底消除了非 GEMM 区的冗余激活显存！

</div>

### 3.3 多头自注意力（MHA）跨头并行与单层总通信核算

在 Transformer 的另一半——**自注意力层**（Slides 30–33）中，单头缩放点积注意力定义为：

$$
\text{Attention}(Q, K, V) = \text{softmax}\!\left(\frac{Q K^T}{\sqrt{d}}\right) V
$$

Slide 32 提出第二个关键设计洞察：**为什么 Transformer 采用多头自注意力（Multi-Head Self-Attention）？** 设隐藏维度 $H$ 被划分为 $h$ 个独立的注意力头（每头维度 $d = H / h$）：

$$
Y_i = \text{Attention}(Q_i, K_i, V_i) = \text{softmax}\!\left(\frac{Q_i K_i^T}{\sqrt{d}}\right) V_i, \qquad Z = \text{Concat}(Y_0, \dots, Y_{h-1}) W_o
$$

从并行计算机体系结构视角看，多头机制带来了天然的“**按头无通信并行**”结构：
1. **Q / K / V 线性投影（列并行）**：将 $W_Q, W_K, W_V \in \mathbb{R}^{H \times H}$ 沿注意力头维度（输出通道维度）切分到 $P$ 张 GPU 上，每张卡独占 $h / P$ 个完整的注意力头（要求 $P \mid h$）；
2. **本地缩放点积与 Softmax（零通信）**：由于每个注意力头的 $Q_i K_i^T$、$\text{softmax}$ 以及乘以 $V_i$ 完全局限在单个头内部，**尽管 Softmax 是跨序列长度 $s$ 的归约操作，但它在特征/头维度上完全独立**，因此整段注意力矩阵计算在各卡本地 100% 并行执行，**零跨卡通信**；
3. **输出投影 $W_o$（行并行）**：多头拼接结果 $\text{Concat}(Y_0, \dots, Y_{h-1})$ 恰好天然按列分布在 $P$ 张 GPU 上，直接与按行切分的输出投影矩阵 $W_o = [W_{o,1}; \dots; W_{o,P}]$ 做本地矩阵乘，最后通过出口算子 $g$ 执行**唯一一次 AllReduce**（Sum）得到完整输出 $Z$！

```text
================= Megatron-LM 单 Transformer 层张量并行全景 (TP = 2) =================

      [1. Multi-Head Self-Attention 块]                    [2. MLP / FFN 块]
              完整输入 X [B, H]                            完整输入 X' [B, H]
                     │                                            │
                 [算子 f]  (Fwd: Id / Bwd: AR)                [算子 f]  (Fwd: Id / Bwd: AR)
           ┌─────────┴─────────┐                        ┌─────────┴─────────┐
         GPU 1               GPU 2                    GPU 1               GPU 2
    (Heads 0..h/2-1)    (Heads h/2..h-1)          ┌───────────┐       ┌───────────┐
   ┌────────────────┐  ┌────────────────┐         │ X' · A1   │       │ X' · A2   │  A 列切分
   │ W_Q1,W_K1,W_V1 │  │ W_Q2,W_K2,W_V2 │ 列切分   │  [B, 2H]  │       │  [B, 2H]  │
   │ Local Softmax  │  │ Local Softmax  │ 0 通信   │ Local GeLU│       │ Local GeLU│  0 通信
   │ Local · W_o1   │  │ Local · W_o2   │ 行切分   │ Y1 · WB1  │       │ Y2 · WB2  │  WB 行切分
   └───────┬────────┘  └────────┬───────┘         └─────┬─────┘       └─────┬─────┘
           └─────────┬──────────┘                       └─────────┬─────────┘
                 [算子 g]  (Fwd: AR / Bwd: Id)                [算子 g]  (Fwd: AR / Bwd: Id)
                     ▼                                            ▼
          完整输出 Z_attn [B, H]                       完整输出 Z_mlp [B, H]
          ──► Dropout + Residual + LayerNorm ──►       ──► Dropout + Residual ──► 下层
```

**单 Transformer 层张量并行通信总账**：
- **前向传播**：2 次 AllReduce（MHA 出口 1 次 + MLP 出口 1 次），每次张量元素数为 $B H$，单卡前向传输量 $= 4\frac{P-1}{P} B H$ 元素；
- **反向传播**：2 次 AllReduce（MLP 入口 1 次 + MHA 入口 1 次），单卡反向传输量 $= 4\frac{P-1}{P} B H$ 元素；
- **全层总计**：每层每微批次 **4 次阻塞式关键路径 AllReduce**，单卡总通信量 $= \mathbf{8\frac{P-1}{P} B H}$ 元素（BF16 下为 $16\frac{P-1}{P} B H$ 字节）。Slide 34 展示了 Megatron-LM 将该方案与数据并行结合后，在 512 张 GPU 上实现了接近线性的高扩展效率。

---

## 四、流水线模型并行（PP）：微批次调度、气泡公式与激活显存博弈

即使将单层内部通过张量并行切满单机 8 张 GPU，当模型深度达到 80 层、96 层甚至上百层时，整机显存仍然装不下全部网络层。此时必须沿**模型深度方向**将连续的若干层打包为一个阶段（Stage），部署到不同设备或节点上——这就是**流水线模型并行**（Pipeline Model Parallelism, PP，Slides 19–23）。

### 4.1 朴素模型并行的空转灾难与 GPipe 微批次流水线

若直接把深度为 $L$ 的模型切分到 $p$ 个 Worker（Stage $0 \dots p-1$）上，每次送入整个 Mini-batch 执行完前向再反向（Slide 20 朴素模型并行），由于严格的前后层依赖，**任意时刻全集群只有 1 个 Worker 在工作，其余 $p - 1$ 个 Worker 全部空转**。设单阶段处理前向与反向的时间分别为 $t_f$ 与 $t_b$，总耗时 $T_{\text{naive}} = p(t_f + t_b)$，空转气泡占比高达：

$$
f_{\text{bubble}}^{\text{naive}} = \frac{(p - 1)(t_f + t_b)}{p(t_f + t_b)} = \frac{p - 1}{p}
$$

当 $p = 8$ 时，高达 **$87.5\%$** 的昂贵 GPU 算力都在白白浪费！

**GPipe**（Huang et al., NeurIPS '19；Slides 21–23）引入了计算机体系结构中最经典的指令流水线思想：将一个全局 **Mini-batch** 切分为 $m$ 个更小的**微批次（Micro-batches）**，让不同微批次的前向与反向计算在 $p$ 个流水线阶段上重叠推进；所有 $m$ 个微批次共享上一轮刷新后的同一版本权重，待全部反向梯度回传并累加完毕后，统一执行一次 **Pipeline Flush** 同步更新权重，保证与单机同步 SGD 在数学上完全等价。

![GPipe 微批次流水线并行对比朴素模型并行：将 Mini-batch 切分为 4 个微批次并引入 Pipeline Flush，使前向与反向跨 4 个 Worker 重叠推进，显著压缩空转气泡](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s21.png)

<div class="formula-card" markdown="1">
<div class="box-label">核心推导 · GPipe 气泡率双口径辨析与三大调节约束（Slides 22–23）</div>

设每个微批次在单个流水线阶段上的前向耗时为 $t_f$、反向耗时为 $t_b$（标准 Transformer 中因反向需同时计算激活梯度与权重梯度，通常有 $t_b \approx 2 t_f$）：
- **前向总时间线**：第 1 个微批次走完 $p$ 个阶段需 $p t_f$，随后剩余 $m - 1$ 个微批次每拍吐出 1 个，全部前向结束耗时 $(m + p - 1) t_f$；
- **反向总时间线**：对称地，全部 $m$ 个微批次反向结束耗时 $(m + p - 1) t_b$；
- **单次 Mini-batch 墙钟总耗时**：$T_{\text{GPipe}} = (m + p - 1)(t_f + t_b)$；
- **单阶段有效计算时间**：$T_{\text{ideal}} = m(t_f + t_b)$；
- **单阶段空转气泡总时间**：$T_{\text{bubble}} = T_{\text{GPipe}} - T_{\text{ideal}} = (p - 1)(t_f + t_b)$。

**务必清晰区分学术界与课程中并存的两种“气泡率”定义口径**：
1. **气泡相对有效计算的额外开销比（课件 Slides 22–23 口径）**：
   $$
   r_{\text{bubble}}^{\text{GPipe}} = \frac{T_{\text{bubble}}}{T_{\text{ideal}}} = \frac{(p - 1)(t_f + t_b)}{m t_f + m t_b} = \frac{p - 1}{m}
   $$
2. **气泡占墙钟总迭代时间的比例（Megatron-LM / 系统吞吐利用率口径）**：
   $$
   f_{\text{bubble}}^{\text{GPipe}} = \frac{T_{\text{bubble}}}{T_{\text{GPipe}}} = \frac{p - 1}{m + p - 1}, \qquad \text{硬件有效利用率 } U = 1 - f_{\text{bubble}}^{\text{GPipe}} = \frac{m}{m + p - 1}
   $$
两者精确满足换算关系 $f_{\text{bubble}} = \frac{r_{\text{bubble}}}{1 + r_{\text{bubble}}}$。例如当 $m = 4(p - 1)$ 时，$r_{\text{bubble}} = 25\%$，对应 $f_{\text{bubble}} = 20\%$，硬件利用率 $U = 80\%$。

**压缩气泡的两条路径及其物理反噬（Slide 23）**：
- **路径 1：增大微批次数 $m = \frac{\text{Mini-batch}}{\text{Micro-batch}}$**：
  - 若靠**增大全局 Mini-batch** 拉高 $m$：会触发大 Batch 泛化精度下降与收敛困难（呼应 [Lecture 21](../21_dl_data_parallel/)）；
  - 若靠**缩小单个 Micro-batch** 拉高 $m$：单卡 GEMM 矩阵维度缩水，算术强度跌破 Roofline 拐点，导致 GPU SM 与 Tensor Core 严重吃不饱（呼应 [Lecture 05](../05_cuda_programming/)）。
- **路径 2：减小流水线深度 $p$**：
  - 会使每个 Stage 承载的网络层数 $L / p$ 成倍增加，立刻重新撞上单卡 HBM 显存上限。
</div>

### 4.2 突破 $O(m)$ 显存死结：同步 1F1B、异步 PipeDream 与交错 1F1B

GPipe 存在一个极易导致 OOM 的隐藏死结——**峰值激活显存随微批次数 $m$ 线性爆炸（$O(m)$）**。在 GPipe 的“全前向-全反向（Fill-Drain）”调度中，Stage 0 必须先连续跑完微批次 $1, 2, \dots, m$ 的前向，然后一直苦等到微批次 1 穿过下游再反向回到 Stage 0 才能开始释放第一份激活。也就是说，**想要压低气泡就必须增大 $m$（如 $m \ge 4p$），而增大 $m$ 又让 Stage 0 同时缓存 $m$ 份激活把显存撑爆**。

为了彻底解开这一死结，现代分布式训练系统演化出三条进阶调度路线：

1. **同步 1F1B（PipeDream-Flush / Megatron 1F1B）——气泡不变，显存从 $O(m)$ 骤降至 $O(p)$**：
   将每个阶段 $s \in \{0, 1, \dots, p-1\}$ 的执行重构为严格三段式：
   - **预热期（Warmup）**：阶段 $s$ 仅连续发射 $p - 1 - s$ 个前向微批次，刚好填满下游流水线；
   - **稳态期（1F1B Steady-State）**：每执行 **1 个新微批次前向（1F）**，立即紧接执行 **1 个最早微批次反向（1B）并原地释放其激活显存**；
   - **排空期（Cooldown）**：所有 $m$ 个前向完成后，将剩余 $p - 1 - s$ 个在途微批次逐一反向清空，最后统一执行 Pipeline Flush 同步更新参数。
   - **严格性质**：墙钟总耗时仍严格为 $(m + p - 1)(t_f + t_b)$（气泡率与 GPipe 完全相同，且保持 100% 同步 SGD 数学等价），但在稳态期间每进 1 份激活立刻退 1 份激活，阶段 $s$ 的**峰值在途（In-flight）微批次数被锁死为**：
     $$
     N_{\text{in-flight}}^{\max}(s) = p - s \le p \qquad (\text{当 } m \ge p)
     $$
     峰值激活显存彻底与 $m$ 脱钩！即便把 $m$ 提到 64 或 128 将气泡压至 $5\%$ 以下，Stage 0 也永远只需保存 $p$ 份微批次激活。

2. **异步 PipeDream（无 Flush 零气泡）——权重暂存（Weight Stashing）与陈旧性代价**：
   异步 PipeDream 试图彻底取消 Mini-batch 末尾的 Pipeline Flush，让所有 Stage 永久处于 1F1B 稳态以消除全部气泡。但无 Flush 会引发梯度错配：当微批次 $k$ 在阶段 $s$ 使用权重 $w_s^{(t)}$ 做完前向、绕行下游再反向回到阶段 $s$ 时，期间已有 $p - 1 - s$ 个较早微批次原地更新了权重，此时权重已变为 $w_s^{(t + p - 1 - s)}$。为保证链式法则不发散，阶段 $s$ 必须实施**权重暂存（Weight Stashing）**——为每个在途微批次在 HBM 中多存一份旧权重快照（共 $p - s$ 份权重，显存开销极高）；即便如此，用旧权重算出的梯度仍被迫施加到新权重上，引入延迟步数 $\Delta = p - 1 - s$ 的**版本陈旧性（Stale-Versioning）**，在大语言模型预训练中极易破坏收敛精度。

3. **交错 1F1B（Interleaved 1F1B / 虚拟流水线阶段 $v$，Megatron-LM v2）——同步语义下气泡再降 $v\times$**：
   如何在保持 100% 同步无陈旧性、且不增加 $m$ 的前提下把气泡再砍掉数倍？Interleaved 1F1B（要求 $m$ 为 $p$ 的整数倍）不再让每张 GPU 持有连续的 $L / p$ 层，而是把全模型切分为 $v \cdot p$ 个更细的**虚拟阶段（Model Chunks）**，每张 GPU 交错持有 $v$ 个不连续小块（每块含 $\frac{L}{p \cdot v}$ 层）。例如 $p = 4, v = 2$ 时，GPU 0 负责 Chunk 0 与 Chunk 4，GPU 1 负责 Chunk 1 与 Chunk 5。
   - **气泡严密推导**：单个小块前向与反向耗时均缩至原来的 $\frac{1}{v}$（$t_f' = \frac{t_f}{v},\; t_b' = \frac{t_b}{v}$）；有效计算总量 $(v m)(t_f' + t_b') = m(t_f + t_b)$ 保持不变，但首尾单个气泡步长缩小 $v$ 倍，总气泡时间骤降至 $\frac{p - 1}{v}(t_f + t_b)$！因此：
     $$
     r_{\text{bubble}}^{\text{interleaved}} = \frac{p - 1}{v\, m}, \qquad f_{\text{bubble}}^{\text{interleaved}} = \frac{p - 1}{v\, m + p - 1}
     $$
   - **物理代价（No Free Lunch）**：每个微批次在一次迭代中必须绕行流水线 $v$ 圈，导致**跨节点 P2P 激活通信量增加为原来的 $v$ 倍**；同时 Stage 0 的峰值激活显存相比标准 1F1B 小幅上升约 $\left(1 + \frac{p - 1}{p \cdot v}\right)$ 倍。

| 流水线调度方案 | 墙钟气泡占比 $f_{\text{bubble}}$ | 课件开销比 $r_{\text{bubble}}$ | Stage 0 峰值激活微批次数 | 权重版本数 / 数学等价性 | 跨 Stage P2P 通信量 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **朴素模型并行**（$m=1$） | $\frac{p-1}{p}$ | $p - 1$ | $1$ | $1$ / 严格同步等价 | $1\times$ |
| **GPipe**（Fill-Drain） | $\frac{p-1}{m+p-1}$ | $\frac{p-1}{m}$ | **$m$（随 $m$ 爆炸）** | $1$ / 严格同步等价 | $1\times$ |
| **同步 1F1B**（Megatron） | $\frac{p-1}{m+p-1}$ | $\frac{p-1}{m}$ | **$p$（与 $m$ 解耦）** | $1$ / 严格同步等价 | $1\times$ |
| **异步 PipeDream** | $\approx 0$ | $\approx 0$ | $p$ | **$p$ 份权重快照** / 存在陈旧梯度 | $1\times$ |
| **Interleaved 1F1B**（$v$ 块） | $\frac{p-1}{vm+p-1}$ | $\frac{p-1}{vm}$ | $\approx p\!\left(1 + \frac{p-1}{pv}\right)$ | $1$ / 严格同步等价 | **$v\times$** |

### 4.3 甘特调度图精确对比与激活重计算

下方的精确时间刻度甘特图（$p = 4$ 阶段，$m = 8$ 微批次，每格 $= t_f$，设 $t_b = 2 t_f$；`F1` 占 1 格，`B1B1` 占 2 格，`..` 为气泡空转）直观揭示了 GPipe 与同步 1F1B 为何“气泡分秒不差、峰值显存却直接腰斩”：

```text
================== (A) GPipe (Fill-Drain): Stage 0 峰值在途激活 = m = 8 ==================
Tick:  0  1  2  3  4  5  6  7  8  9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32
S0  : |F1|F2|F3|F4|F5|F6|F7|F8|..|..|..|..|..|..|..|..|..|B1B1|B2B2|B3B3|B4B4|B5B5|B6B6|B7B7|B8B8|
S1  : |..|F1|F2|F3|F4|F5|F6|F7|F8|..|..|..|..|..|..|B1B1|B2B2|B3B3|B4B4|B5B5|B6B6|B7B7|B8B8|..|..|
S2  : |..|..|F1|F2|F3|F4|F5|F6|F7|F8|..|..|..|B1B1|B2B2|B3B3|B4B4|B5B5|B6B6|B7B7|B8B8|..|..|..|..|
S3  : |..|..|..|F1|F2|F3|F4|F5|F6|F7|F8|B1B1|B2B2|B3B3|B4B4|B5B5|B6B6|B7B7|B8B8|..|..|..|..|..|..|
       ▲                                                  ▲
       S0 在 Tick=8 囤积全部 8 份激活 (F1..F8)，直到 Tick=17 才开始释放 B1！
       总耗时 = (8+4-1)*(1+2) = 33 格；气泡 = 3*3 = 9 格；f_bubble = 9/33 = 27.3% (r_bubble = 3/8 = 37.5%)

================ (B) 同步 1F1B (PipeDream-Flush): Stage 0 峰值在途激活 = p = 4 ================
Tick:  0  1  2  3  4  5  6  7  8  9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32
S0  : |F1|F2|F3|F4|..|..|..|..|..|B1B1|F5|B2B2|F6|B3B3|F7|B4B4|F8|B5B5|B6B6|B7B7|B8B8|  <- 峰值在途=4 (F1..F4)
S1  : |..|F1|F2|F3|..|..|..|B1B1|F4|B2B2|F5|B3B3|F6|B4B4|F7|B5B5|F8|B6B6|B7B7|B8B8|..|  <- 峰值在途=3 (F1..F3)
S2  : |..|..|F1|F2|..|B1B1|F3|B2B2|F4|B3B3|F5|B4B4|F6|B5B5|F7|B6B6|F8|B7B7|B8B8|..|..|  <- 峰值在途=2 (F1..F2)
S3  : |..|..|..|F1|B1B1|F2|B2B2|F3|B3B3|F4|B4B4|F5|B5B5|F6|B6B6|F7|B7B7|F8|B8B8|..|..|  <- 峰值在途=1 (F1)
      |<--Warmup-->|<------------ 1F1B 稳态 (1F 进 1 份，1B 立刻释放 1 份) ---------->|<--Cooldown-->|
      总耗时依然严格 = 33 格（气泡仍为 9 格 = 27.3%），但 S0 峰值激活显存直接减半（8 → 4）！
```

当单卡承载多个 Transformer 层、即便用了同步 1F1B 仍面临层内激活压力时，需叠加**激活重计算（Activation Recomputation / Gradient Checkpointing）**——典型的以计算换显存策略：
- **全量重计算（Full Recomputation）**：前向仅在每个 Transformer 层入口保存 1 份尺寸为 $b \cdot s \cdot H$ 的检查点，丢弃层内全部中间激活；反向经过该层时，从入口检查点重算一遍前向以恢复所需激活。总计算量从 $1\times\text{Fwd} + 2\times\text{Bwd} = 3\times$ 增至 $1 + 1 + 2 = 4\times$（**仅多出 $33.3\%$ FLOPs**），却将激活显存压缩 $5\times\text{--}10\times$（跨 $L$ 层每隔 $\sqrt{L}$ 层设点时从 $O(L)$ 降至 $O(\sqrt{L})$）。
- **选择性重计算（Selective Recomputation, Megatron-LM v3）**：精准剖析各算子的“显存/算力比”，**只丢弃并重算显存极大但 FLOPs 极小的算子**（即 Attention 中的 $QK^T$ 矩阵、Softmax、Dropout 与 GeLU），而保留大矩阵 GEMM 激活，从而以 **$< 10\%$ 的额外计算耗时**换取 **$> 70\%$ 的激活显存削减**。

---

## 五、3D 混合并行、集群硬件拓扑映射与常见工程陷阱

### 5.1 数据、张量、流水线三维并行综合权衡

正如 Slides 24–26 所总结的，没有任何单一并行维度能够独立支撑万亿级模型在数千张 GPU 上的高效训练。现代工业框架（DeepSpeed、Megatron-LM）的绝对标配是**3D 混合并行**：

$$
N_{\text{GPU}} = \text{TP} \times \text{PP} \times \text{DP}
$$

![数据并行、模型并行与流水线并行优缺点全景对比：训练超大规模深度学习模型必须将三类并行范式与相关显存优化有机结合](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s25.png)

| 核心维度 | 张量并行（TP） | 流水线并行（PP） | 数据并行（DP / ZeRO） |
| :--- | :--- | :--- | :--- |
| **切分对象** | 单层内部权重矩阵（列/行切分） | 模型深度上的连续网络层 | 全局 Mini-batch 样本 |
| **核心通信原语** | AllReduce（配 SP 后为 RS + AG） | 点对点 P2P `Send` / `Recv` | AllReduce（ZeRO 为 RS + AG） |
| **单迭代通信频次** | **极高**（每层前向 2 次 + 反向 2 次，且每微批次均触发） | **中等**（相邻 Stage 边界每微批次 1 次） | **极低**（整个 Mini-batch 仅 1 次，可跨微批次累积） |
| **通信-计算重叠能力** | **极差**（紧耦合强依赖，直接阻塞下一算子） | **中等**（异步 P2P 可与相邻计算部分掩盖） | **极佳**（反向逐层产梯度时后台流水 AllReduce） |
| **单次通信数据量** | $O(b \cdot s \cdot H)$（随隐层宽度与序列长线性增长） | $O(b \cdot s \cdot H)$（仅边界单张量，总流量最小） | $O(\Phi_{\text{stage}})$（当前分片全部参数梯度） |
| **静态显存缩减倍率** | 权重/梯度/优化器均降至 $1/\text{TP}$ | 权重/梯度/优化器均降至 $1/\text{PP}$ | 原生 DP 不减显存；ZeRO-1/2/3 依次切分优化器/梯度/权重 |
| **主要扩展瓶颈** | 极度依赖高带宽低延迟互联，**通常 $\text{TP} \le 8$** | 气泡率 $\frac{\text{PP}-1}{M+\text{PP}-1}$ 与首尾负载均衡 | 全局 Batch Size 泛化上限与超大群组同步延迟 |
| **最佳物理互连层级** | **节点内 NVLink / NVSwitch**（H100 单卡双向 900 GB/s） | **跨节点 InfiniBand / RoCE P2P**（400 Gbps = 50 GB/s） | **跨节点 Fat-Tree InfiniBand 集合网络** |

### 5.2 物理互连层级映射铁律与 64 卡集群拓扑图

回顾 [Lecture 15：片上与集群互连网络](../15_interconnects/)，现代 GPU 集群天然呈现剧烈的**分级带宽断层**——单台 8 卡 H100 服务器内部通过 NVSwitch 提供高达 **900 GB/s**（单向 450 GB/s）的全互联带宽与亚微秒延迟；而跨越机柜走向节点间 InfiniBand/RoCE 网络时，单卡可用网络带宽骤降约 **$9\times\text{--}18\times$**（如单卡 400 Gbps = 50 GB/s）。

由此导出 3D 并行物理拓扑映射的**黄金第一铁律**：
> **永远把通信频率最高、最不可掩盖（阻塞在关键路径上）的并行维度，放置在物理带宽最高、网络直径最短的互连层级上！**

映射到一座 8 节点 $\times$ 8 卡 = 64 GPU 集群上，典型工业配置 `TP = 8, PP = 4, DP = 2` 的物理布线如下：

```text
===================== 64-GPU 集群 3D 并行物理拓扑映射 =====================
物理硬件: 8 台服务器节点 (Node 0..7)，每节点 8 张 H100 GPU (节点内 NVSwitch 900 GB/s)
并行映射: TP = 8 (节点内全互联) × PP = 4 (跨 4 节点 P2P) × DP = 2 (2 组完整流水线副本)

         ┌─── DP Replica 0 (Nodes 0..3) ───┐      ┌─── DP Replica 1 (Nodes 4..7) ───┐
         │                                 │      │                                 │
Stage 0: │ [ Node 0: GPU 0..7 (TP=8) ] ◄═══╪══════╪═══► [ Node 4: GPU 0..7 (TP=8) ] │
         │      ▲ NVSwitch 900 GB/s        │  DP  │        ▲ NVSwitch 900 GB/s      │
         │      │ (跨机 IB P2P Send/Recv)  │ All- │        │ (跨机 IB P2P Send/Recv)│
         │      ▼                          │ Red. │        ▼                        │
Stage 1: │ [ Node 1: GPU 0..7 (TP=8) ] ◄═══╪══════╪═══► [ Node 5: GPU 0..7 (TP=8) ] │
         │      │ (跨机 IB P2P Send/Recv)  │  (同 │        │ (跨机 IB P2P Send/Recv)│
         │      ▼                          │ Stage│        ▼                        │
Stage 2: │ [ Node 2: GPU 0..7 (TP=8) ] ◄═══╪══同TP╪═══► [ Node 6: GPU 0..7 (TP=8) ] │
         │      │ (跨机 IB P2P Send/Recv)  │ Rank │        │ (跨机 IB P2P Send/Recv)│
         │      ▼                          │ 同步)│        ▼                        │
Stage 3: │ [ Node 3: GPU 0..7 (TP=8) ] ◄═══╪══════╪═══► [ Node 7: GPU 0..7 (TP=8) ] │
         └─────────────────────────────────┘      └─────────────────────────────────┘
          ▲ 纵向跨节点: PP 通信 (仅传边界 [b, s, H] 激活，流量小、易异步隐藏)
          ▲ 横向跨副本: DP 通信 (仅在 Mini-batch 末尾同步对应同 Stage、同 TP Rank 的 GPU 梯度)
```

### 5.3 六大高频工程误区与系统诊断清单（Pitfalls）

<div class="compare-grid">
<div class="compare-card" markdown="1">
<h4>误区 1：盲目跨节点扩展张量并行（TP &gt; 8）</h4>

认为“显存不够就把 TP 从 8 调到 16”。一旦 TP 跨出 NVSwitch 域走机间 InfiniBand，每层 4 次无法隐藏的关键路径 AllReduce 会瞬间将通信占比从 ~25% 拉爆至 **80% 以上**，算力利用率雪崩。跨节点扩展显存必须改用 **PP** 或 **ZeRO-3 / FSDP**。

</div>
<div class="compare-card" markdown="1">
<h4>误区 2：在列并行与行并行之间插入非逐元素算子</h4>

Megatron-LM 省去中间通信的前提是 $\text{GeLU}$ 为纯逐元素操作。如果在升维与降维矩阵乘之间插入 **LayerNorm** 或跨隐藏维的归一化，则各卡缺乏全局均值与方差，必须先 AllGather/AllReduce，列行配对的零通信红利瞬间瓦解。

</div>
<div class="compare-card" markdown="1">
<h4>误区 3：混淆张量并行中的 Dropout 随机数种子</h4>

在 `g` 之后的残差 Dropout 区域，所有 TP 卡持有相同的完整输出，**必须使用完全一致的 RNG 种子**以确保各卡掩码同步；但在 Attention 内部各卡负责不同注意力头时，**必须使用互异的 RNG 种子**，否则不同头会产生完全相关的退化掩码。

</div>
<div class="compare-card" markdown="1">
<h4>误区 4：按层数均分流水线却忽略首尾“重负载”</h4>

Stage 0 额外承载词表 **Embedding 查找表**，Stage $p-1$ 额外承载巨大的 **LM Head 分类投影与 Cross-Entropy 损失**（词表大小 $V \ge 50\text{k}\text{--}128\text{k}$）。若机械均分 Transformer 层数，首尾阶段会成为显存与计算双瓶颈，导致整条流水线出现严重非对称气泡！工业实践通常令首尾 Stage 少放 1–2 层（或使用共享/切分词表并行）。

</div>
<div class="compare-card" markdown="1">
<h4>误区 5：混用两套气泡公式或误判 1F1B 气泡收益</h4>

① 课件 $\frac{p-1}{m}$ 是气泡与有效计算之比，而墙钟时间占比是 $\frac{p-1}{m+p-1}$，当 $m$ 较小时二者相差极大（如 $p=4, m=4$ 时分别为 $75\%$ 与 $42.9\%$）；② **同步 1F1B 并不降低气泡率**，它的核心贡献是将峰值激活显存从 $O(m)$ 压低至 $O(p)$，从而让你有显存余量去增大 $m$ 间接压缩气泡。

</div>
<div class="compare-card" markdown="1">
<h4>误区 6：把微批次 $b$ 压得过小以追求极低理论气泡</h4>

虽然减小单微批次大小 $b$ 能增大微批次数 $m$ 从而美化理论气泡公式，但当 $b \cdot s$ 过小时，GPU 上的 GEMM 从计算受限（Compute-Bound）退化为 HBM 带宽受限（Memory-Bound），Tensor Core 实际 TFLOPS 暴跌，端到端吞吐反而大幅倒退。

</div>
</div>

---

## 六、互动实验与深度工程自测题

### 6.1 交互实验：互连网络拓扑带宽与 3D 并行扩展边界验证

3D 混合并行的真实性能天花板最终受制于底层互连拓扑的**网络直径**与**对分带宽**（Bisection Bandwidth，详见 [Lecture 15](../15_interconnects/)）。利用下方交互计算器，亲手调节节点网格边长 $k$（总节点 $N = k^2$）与单链路带宽 $B$，完成三项量化观察实验：

<div data-widget="cmu418-interconnect"></div>

<div class="intuition-box" markdown="1">
<div class="box-label">实验指引 · 将互连拓扑指标直接映射到分布式 DL 通信原语</div>

1. **实验 A（Ring 拓扑的扩展悬崖）**：将单链路带宽固定为 $B = 50\text{ GB/s}$（近似 400 Gbps InfiniBand），把网格从 $k = 2$（$N = 4$）一路拖到 $k = 16$（$N = 256$）。观察 **Ring 对分带宽始终锁死在 $2B = 100\text{ GB/s}$** 且直径飙升至 128 跳——这解释了为什么超大集群上不能只依赖纯逻辑单环做跨机延迟敏感通信，而需要结合 Tree / 2D-Torus / Fat-Tree 拓扑与分层 AllReduce（Hierarchical AllReduce：节点内 NVSwitch + 节点间 IB）。
2. **实验 B（2D Mesh vs 2D Torus 吞吐翻倍）**：固定 $N = 64$（$k = 8$），对比 2D Mesh 与 2D Torus：增加首尾回绕链路后，直径减半（$14 \to 8$ 跳）、对分带宽翻倍（$400 \to 800\text{ GB/s}$）。Google TPU Pod 正是利用 2D/3D Torus 互联承载跨芯片张量并行与数据并行。
3. **实验 C（节点内 vs 跨节点带宽鸿沟）**：对比 $B = 200\text{ GB/s}$ 级高速直连与 $B = 50\text{ GB/s}$ 级机间链路的每节点均分对分带宽，感受为何 Megatron 3D 并行必须把高频阻塞的 **TP** 严格关在节点内，而将 **PP** 与 **DP** 放在跨机网络上。
</div>

### 6.2 深度推导与工程计算自测题

<details class="problem-details">
<summary>自测题 1：单线性层通信临界点判定与 CNN 跨层（DP → TP）边界通信核算</summary>
<div class="details-body" markdown="1">

**题目**：考虑一个部署在 $P = 8$ 张 GPU 上的线性层 $y = W x$（BF16 精度，每元素 $2\text{ B}$），权重维度 $C_{\text{in}} = 16384,\; C_{\text{out}} = 4096$，全局批次大小 $B = 512$。假设集合通信均采用带宽最优的 Ring 算法。
1. 分别计算以下三种策略下**每张 GPU** 在单次迭代（含前向、反向与梯度同步）中的总通信量（单位：MB，以 $1\text{ MB} = 10^6\text{ B}$ 计）：
   - (a) 数据并行（DP）；
   - (b) 张量并行——输出切分（Partition Output，假设前一层为 DP）；
   - (c) 张量并行——输出归约（Reduce Output）。
2. 指出这三种策略中通信量最小者，并求出当 $B$ 增大到多少时，DP 的通信量才会反超该最优 TP 策略？
3. 解释为什么对于同一模型前段的 $3\times 3$ 卷积层（$C_{\text{in}} = 256, C_{\text{out}} = 256$，输出特征图空间尺寸 $H_{\text{out}} = W_{\text{out}} = 56$，$B = 512$），最优策略会彻底反转回 DP？

---

**解析与推导**：

**1. 三种策略的 $P = 8$ 单卡总通信量（公共因子 $2 \frac{P-1}{P} \times 2\text{ B} = 2 \times \frac{7}{8} \times 2\text{ B} = 3.5\text{ B/元素}$）**：
- **(a) 数据并行（DP）**：同步参数梯度 $\nabla W$（元素数 $C_{\text{out}} C_{\text{in}} = 4096 \times 16384 = 67,108,864$）：
  $$
  V_{\text{DP}} = 3.5 \times 67,108,864\text{ B} \approx \mathbf{234.88\text{ MB}}
  $$
- **(b) 张量并行——输出切分（Partition Output）**：前向 `AllGather(x)` + 反向 `ReduceScatter`($\nabla x$)，等效单次 AllReduce 规模 $B \cdot C_{\text{in}} = 512 \times 16384 = 8,388,608$：
  $$
  V_{\text{TP-out}} = 3.5 \times 8,388,608\text{ B} \approx \mathbf{29.36\text{ MB}}
  $$
- **(c) 张量并行——输出归约（Reduce Output）**：前向 `AllReduce(y)` + 反向 $0$，规模 $B \cdot C_{\text{out}} = 512 \times 4096 = 2,097,152$：
  $$
  V_{\text{TP-red}} = 3.5 \times 2,097,152\text{ B} \approx \mathbf{7.34\text{ MB}}
  $$

**2. 最优策略与临界批次阈值**：
- 因为这是一个显著的降维层（$C_{\text{out}} = 4096 < C_{\text{in}} = 16384$）且批次远小于维度，**张量并行**（输出归约）最优，通信量仅为 DP 的 **$3.1\%$**（节省 $32\times$）！
- DP 反超该策略的条件为 $C_{\text{out}} C_{\text{in}} < B C_{\text{out}} \iff B > C_{\text{in}} = \mathbf{16384}$。

**3. 卷积层彻底反转回 DP 的量化验证**：
- 卷积核参数总量仅 $3 \times 3 \times 256 \times 256 = 589,824$ 元素，DP 同步梯度单卡仅传输 $3.5 \times 589,824 \approx \mathbf{2.06\text{ MB}}$；
- 而单层空间激活元素数高达 $B \cdot H_{\text{out}} \cdot W_{\text{out}} \cdot C = 512 \times 56 \times 56 \times 256 \approx 4.11 \times 10^8$ 元素，若用 TP 跨卡传激活，单卡传输量将暴增至 $3.5 \times 4.11 \times 10^8 \approx \mathbf{1438.6\text{ MB}}$——比 DP 整整贵出 **$697\times$**！这定量印证了 Slides 17–18 的 CNN 混合并行铁律。

</div>
</details>

<details class="problem-details">
<summary>自测题 2：Megatron-LM 张量并行在 H100 NVLink vs 跨机 InfiniBand 上的算力-通信比量化</summary>
<div class="details-body" markdown="1">

**题目**：考虑一个隐藏维度 $H = 8192$、前馈隐层宽度 $4H = 32768$ 的标准 Transformer 层，训练精度为 BF16（$2\text{ B/元素}$），单微批次 Token 总数 $B = b \cdot s = 4096$，运行在 $\text{TP} = 8$ 张 NVIDIA H100 GPU 上（单卡有效 BF16 Tensor Core 算力 $C_{\text{eff}} = 600\text{ TFLOPS}$，节点内 NVLink 单向有效带宽 $BW_{\text{NVLink}} = 400\text{ GB/s}$）。
1. 计算该单个 Transformer 层在**前向传播**中的总矩阵乘 FLOPs（计入 $W_Q, W_K, W_V, W_o$ 与双层 MLP，忽略 $O(s^2 H)$ 注意力点积项），并求每张 GPU 的前向计算时间 $T_{\text{comp}}$；
2. 利用 Ring AllReduce 公式，计算每张 GPU 在该层前向传播中的通信时间 $T_{\text{comm}}^{\text{NVLink}}$；
3. 计算前向通信占比 $\frac{T_{\text{comm}}}{T_{\text{comp}} + T_{\text{comm}}}$；若错误地将 $\text{TP} = 8$ 跨机部署在单向带宽仅 $40\text{ GB/s}$ 的 InfiniBand 上，该通信占比会恶化到多少？

---

**解析与推导**：

**1. 单层前向 FLOPs 与单卡计算时间**：
- 矩阵乘 $[B, M] \times [M, N]$ 的浮点运算量为 $2 B M N$（乘加各计 1 FLOP）。
- Attention 4 个 $H \times H$ 线性投影（$W_Q, W_K, W_V, W_o$）：$\text{FLOPs}_{\text{attn}} = 4 \times 2 B H^2 = 8 B H^2$；
- MLP 两层投影（$H \times 4H$ 与 $4H \times H$）：$\text{FLOPs}_{\text{mlp}} = 2 \times 2 B (H \cdot 4H) = 16 B H^2$；
- 单层前向总计 $= 24 B H^2 = 24 \times 4096 \times 8192^2 = 24 \times 2^{38} \approx \mathbf{6.597\text{ TFLOPs}}$。
- 均分至 $\text{TP} = 8$ 卡，每卡计算量 $= 6.597 / 8 = 0.8246\text{ TFLOPs}$，前向计算耗时：
  $$
  T_{\text{comp}} = \frac{0.8246\text{ TFLOPs}}{600\text{ TFLOP/s}} \approx \mathbf{1.374\text{ ms}}
  $$

**2. 每卡前向通信时间（节点内 NVLink）**：
- Megatron-LM 单层前向共执行 **2 次 AllReduce**（MHA 出口 + MLP 出口），每次张量体积为：
  $$
  V_{\text{tensor}} = B \cdot H \cdot 2\text{ B} = 4096 \times 8192 \times 2\text{ B} = 67,108,864\text{ B} \approx 0.06711\text{ GB}
  $$
- $P = 8$ 时，2 次 Ring AllReduce 的单卡总单向发送量：
  $$
  V_{\text{fwd,comm}} = 2 \times 2\frac{8 - 1}{8} \times 0.06711\text{ GB} = 3.5 \times 0.06711\text{ GB} \approx \mathbf{0.2349\text{ GB}}
  $$
- 在 $400\text{ GB/s}$ NVLink 上的通信耗时：
  $$
  T_{\text{comm}}^{\text{NVLink}} = \frac{0.2349\text{ GB}}{400\text{ GB/s}} \approx \mathbf{0.587\text{ ms}}
  $$

**3. 通信占比对比（NVLink vs 跨机 IB）**：
- **节点内 NVLink（400 GB/s）**：
  $$
  \frac{0.587}{1.374 + 0.587} \approx \mathbf{29.9\%}
  $$
  可见即便在顶级 NVSwitch 互联上，$\text{TP} = 8$ 的阻塞通信占比已逼近三成（工程中常需结合 GEMM-AllReduce 分块异步融合进一步掩盖）。
- **跨机 InfiniBand（40 GB/s，带宽降为 $1/10$）**：$T_{\text{comm}}^{\text{IB}} = 5.87\text{ ms}$，通信占比瞬间飙升至：
  $$
  \frac{5.87}{1.374 + 5.87} \approx \mathbf{81.0\%}
  $$
  超过八成时间被浪费在等待跨机同步上——这就是 **TP 严禁轻易跨出单机 NVLink 域** 的定量铁证。

</div>
</details>

<details class="problem-details">
<summary>自测题 3：GPipe vs 同步 1F1B vs Interleaved 1F1B 的气泡率与峰值激活显存计算</summary>
<div class="details-body" markdown="1">

**题目**：某集群采用 $p = 8$ 级流水线并行训练一个 $L = 64$ 层的 Transformer 模型，每个全局 Mini-batch 切分为 $m = 16$ 个微批次。已知单个微批次流经 1 个 Transformer 层需缓存 $0.25\text{ GB}$ 的前向激活显存（已启用选择性重计算）。请分别计算以下三种调度方案的 (a) 墙钟气泡占比 $f_{\text{bubble}}$ 与课件开销比 $r_{\text{bubble}}$、(b) 硬件有效利用率 $U$、(c) Stage 0 的峰值激活显存占用：
1. **GPipe（Fill-Drain）**；
2. **同步 1F1B（PipeDream-Flush）**；
3. **Interleaved 1F1B（虚拟阶段数 $v = 4$，每张 GPU 持有 4 个不连续的 2 层小块）**，并指出跨 Stage P2P 通信量的变化倍数。

---

**解析与推导**：

每个 Stage（包括 Stage 0）总共承载 $L / p = 64 / 8 = 8$ 层，因此**每 1 个完整穿过 Stage 0 全部 8 层的微批次**需要 $8 \times 0.25\text{ GB} = 2.0\text{ GB}$ 激活显存。

**1. GPipe（Fill-Drain）**：
- (a) 课件开销比 $r_{\text{bubble}} = \frac{p-1}{m} = \frac{7}{16} = \mathbf{43.75\%}$；墙钟气泡占比 $f_{\text{bubble}} = \frac{p-1}{m+p-1} = \frac{7}{23} \approx \mathbf{30.43\%}$；
- (b) 硬件利用率 $U = \frac{16}{23} \approx \mathbf{69.57\%}$；
- (c) Stage 0 峰值激活显存：需同时囤积全部 $m = 16$ 个微批次的激活，占用 $16 \times 2.0 = \mathbf{32.0\text{ GB}}$。

**2. 同步 1F1B（PipeDream-Flush）**：
- (a)(b) 气泡比与利用率与 GPipe 完全相同：$r_{\text{bubble}} = 43.75\%$，$f_{\text{bubble}} = \mathbf{30.43\%}$，$U = \mathbf{69.57\%}$；
- (c) Stage 0 峰值在途微批次数锁死为 $p = 8$，峰值激活显存 $= 8 \times 2.0 = \mathbf{16.0\text{ GB}}$（**直接减半**；若后续把 $m$ 扩到 64 压低气泡，GPipe 会飙至 $128\text{ GB}$ 崩溃，而同步 1F1B 依然纹丝不动保持在 $16.0\text{ GB}$）。

**3. Interleaved 1F1B（$v = 4$）**：
- (a) 课件开销比 $r_{\text{bubble}} = \frac{7}{4 \times 16} = \frac{7}{64} \approx \mathbf{10.94\%}$（精准缩小 $4\times$）；墙钟气泡占比：
  $$
  f_{\text{bubble}}^{\text{interleaved}} = \frac{p - 1}{v m + p - 1} = \frac{7}{64 + 7} = \frac{7}{71} \approx \mathbf{9.86\%}
  $$
- (b) 硬件利用率跃升至 $U = \frac{64}{71} \approx \mathbf{90.14\%}$（提升超 20 个百分点！）；
- (c) Stage 0 峰值激活显存按 Megatron-LM v2 理论增长因子 $\left(1 + \frac{p-1}{pv}\right) = 1 + \frac{7}{32} \approx 1.219$ 计算，约为 $16.0 \times 1.219 \approx \mathbf{19.5\text{ GB}}$；同时跨设备 P2P 激活通信量**增加为原来的 $4\times$**（只要机间 IB 带宽能在单个 2 层小块的计算时间内异步隐藏这 $4\times$ P2P 通信，便是净赚 20% 有效算力）。

</div>
</details>

<details class="problem-details">
<summary>自测题 4：Megatron-LM 架构变异诊断——打破列行配对与插入跨通道算子的后果</summary>
<div class="details-body" markdown="1">

**题目**：某工程师在魔改 Megatron-LM 的 MLP 模块时提出了两项修改，希望保持数学等价性并在 $\text{TP} = P$ 张卡上正确训练：
- **修改 A**：为了统一代码风格，取消“列并行 $\to$ 行并行”的切换，将两层线性层全部改为**列并行**（输出切分）；
- **修改 B**：保留“列并行 $\to$ 行并行”，但在第一层 $\text{GeLU}(X A)$ 输出之后、第二层矩阵乘 $W_B$ 之前，额外插入一个标准的 **LayerNorm** 层（跨 $4H$ 隐藏维度做均值与方差归一化）。

请分别剖析修改 A 和修改 B 会破坏原有数据流的哪一条代数性质？为了维持数学等价性，它们各自必须额外付出多少单卡通信量（前向 + 反向）？

---

**解析与推导**：

**1. 修改 A（两层全用列并行，不切换维度）的后果**：
- **破坏的性质**：第一层列并行后，每张卡仅持有中间激活 $Y$ 的局部列分片 $Y_k \in \mathbb{R}^{B \times (4H/P)}$；但若第二层也是列并行，第二层要求每张卡持有**完整的输入 $Y \in \mathbb{R}^{B \times 4H}$** 才能乘以自己的列分片权重 $W_{B,k} \in \mathbb{R}^{4H \times (H/P)}$！
- **被迫付出的通信代价**：
  - 前向：第一层结束后必须对宽达 $4H$ 的张量 $Y$ 执行 `AllGather(Y)`（单卡 $\frac{P-1}{P} \cdot 4BH$），第二层结束后若下游需要完整输出还需 `AllGather(Z)`（单卡 $\frac{P-1}{P} BH$）；
  - 反向：对应产生一次 `ReduceScatter`($\nabla Y$)（单卡 $\frac{P-1}{P} \cdot 4BH$）与入口 `AllReduce`($\nabla X$)（单卡 $2\frac{P-1}{P} BH$）。
  - **总账**：单卡总通信量暴增至原来的 **$3\times$ 以上**（中间宽 $4H$ 激活被迫高频穿行 NVLink），彻底抹杀了 Megatron-LM 的核心优势。

**2. 修改 B（在列并行与行并行之间插入 LayerNorm）的后果**：
- **破坏的性质**：Megatron-LM 列并行零通信的充要条件是中间非线性算子为**纯逐元素操作**（如 GeLU、SiLU、ReLU）。而 LayerNorm 需要沿整个 $4H$ 特征维度求全局均值 $\mu = \frac{1}{4H}\sum_{j=1}^{4H} y_j$ 与方差 $\sigma^2 = \frac{1}{4H}\sum_{j=1}^{4H}(y_j - \mu)^2$，产生了**跨卡数据依赖**！
- **最小修复代价（比朴素 AllGather 更聪明的通信方案）**：
  - 朴素做法是先 AllGather 整个 $[B, 4H]$ 激活做 LayerNorm 再切片，代价极高；
  - 正确且带宽最优的分布式 LayerNorm 做法是：每张卡先对本地 $4H/P$ 通道计算局部一阶和 $S_{1,k} = \sum y$ 与二阶和 $S_{2,k} = \sum y^2$（仅 $[B, 2]$ 的极小标量统计张量！），随后对这两个 $[B, 2]$ 统计量做一次微小的 **AllReduce** 拼出全局 $\mu, \sigma^2$，各卡即可在本地独立完成归一化后再送入行并行层（反向同理只需对两个 $[B, 2]$ 梯度规约量做一次 AllReduce）。
  - **深度启示**：虽然流量大幅缩小，但此次微小 AllReduce 仍引入了**额外 2 次强同步延迟屏障**（前向 1 次 + 反向 1 次），在极小批次或高延迟网络上依然会造成显著的 Kernel 同步停顿。

</div>
</details>

<details class="problem-details">
<summary>自测题 5：为 175B 大模型在 128 卡集群上设计 3D 混合并行方案与显存/气泡预算</summary>
<div class="details-body" markdown="1">

**题目**：你需要在 16 个物理节点、共 128 张 80 GB NVIDIA H100 GPU（每节点 8 卡 NVSwitch 全互联，节点间 400 Gbps InfiniBand 互联）上从零预训练一个 $\Phi = 175\text{B}$ 参数、层数 $L = 96$ 的大语言模型，采用混合精度 BF16 + FP32 Adam（静态状态总计 $16\text{ B/param}$，不使用 ZeRO-3）。要求每张 GPU 至少预留 $20\text{ GB}$ 显存给激活、NCCL 缓冲区与内存碎片（即单卡静态显存严格 $\le 60\text{ GB}$），集群全局 Mini-batch 设为 $G = 1024$ 条序列。
1. 结合物理拓扑铁律与整除约束，设计最优的 $(\text{TP}, \text{PP}, \text{DP})$ 3D 并行配比；
2. 核算每张 GPU 的静态显存占用与每个流水线阶段承载的层数，验证是否满足全部硬约束；
3. 当单卡微批次大小分别取 $b = 1$ 与 $b = 4$（后者用于打满 Tensor Core）时，计算每条流水线的微批次数 $m$，并分别给出**同步 1F1B** 与 **Interleaved 1F1B（$v = 2$）** 的墙钟气泡占比 $f_{\text{bubble}}$。

---

**解析与推导**：

**1. 3D 并行配比推导**：
- 全模型静态显存总量：
  $$
  \text{Mem}_{\text{static}}^{\text{total}} = 175 \times 10^9 \times 16\text{ B} = \mathbf{2800\text{ GB}}
  $$
- 满足单卡静态显存 $\le 60\text{ GB}$ 所需的最小模型并行总度：
  $$
  \text{TP} \times \text{PP} \ge \left\lceil \frac{2800}{60} \right\rceil = \mathbf{47}
  $$
- **硬件拓扑映射三步法**：
  1. 优先将 $\text{TP}$ 满配到节点内 8 卡 NVSwitch：$\mathbf{\text{TP} = 8}$（严禁跨机）；
  2. 于是需 $\text{PP} \ge \lceil 47 / 8 \rceil = 6$。为使 $\text{PP}$ 既整除模型层数 $L = 96$ 又整除节点数 16，取 $\mathbf{\text{PP} = 8}$（此时总模型并行度 $\text{TP} \times \text{PP} = 64 \ge 47$）；
  3. 剩余集群算力全部分配给数据并行：$\mathbf{\text{DP} = \frac{128}{8 \times 8} = 2}$。
- **最终方案**：$(\text{TP} = 8,\; \text{PP} = 8,\; \text{DP} = 2)$，物理上对应 2 组完全对称的 8 节点流水线副本。

**2. 显存与负载均衡验证**：
- 单卡静态显存：$\frac{2800\text{ GB}}{64} = \mathbf{43.75\text{ GB}} \le 60\text{ GB}$，留出充裕的 **$36.25\text{ GB}$** 动态空间给激活值与通信缓冲；
- 每阶段承载层数：$L / \text{PP} = 96 / 8 = \mathbf{12\text{ 层}}$（严格整除，便于负载均衡；工程上线时可进一步在首尾 Stage 微调 1 层以抵消 Embedding / LM Head 负载）。

**3. 微批次数 $m$ 与气泡占比核算**：
- 每个 DP 副本分摊的样本数为 $G / \text{DP} = 1024 / 2 = 512$ 条序列，微批次数 $m = \frac{512}{b}$：
  - **配置一（$b = 1 \implies m = 512$）**：
    - 同步 1F1B 气泡占比：$\frac{8 - 1}{512 + 7} = \frac{7}{519} \approx \mathbf{1.35\%}$；
    - Interleaved 1F1B（$v = 2$，每 Chunk 6 层）气泡占比：$\frac{7}{2 \times 512 + 7} = \frac{7}{1031} \approx \mathbf{0.68\%}$。
  - **配置二（$b = 4 \implies m = 128$，兼顾高 Tensor Core 利用率）**：
    - 同步 1F1B 气泡占比：$\frac{7}{128 + 7} = \frac{7}{135} \approx \mathbf{5.19\%}$；
    - Interleaved 1F1B（$v = 2$）气泡占比：$\frac{7}{256 + 7} = \frac{7}{263} \approx \mathbf{2.66\%}$。
- **进阶系统优化思路**：若额外叠加 **ZeRO-1**（仅在 $\text{DP}$ 维度切分占 $12\text{ B/param}$ 的 FP32 优化器状态），单卡静态显存可再大幅下降，从而允许将 $\text{PP}$ 从 8 压缩到 4、把 $\text{DP}$ 从 2 扩至 4，进一步减少跨机流水线级数并充分发挥 DP 后台梯度重叠优势。

</div>
</details>

---

**延伸阅读与课程闭环**：至此，CMU 15-418 完成了从单核流水线（[Lecture 02](../02_ilp/)）、多核与 GPU SIMT（[Lecture 05](../05_cuda_programming/)）、片上缓存一致性与互连拓扑（[Lecture 15](../15_interconnects/)）、领域专用加速器（[Lecture 20C](../20_specialization_csd/)），再到千卡集群分布式数据并行（[Lecture 21](../21_dl_data_parallel/)）与 3D 模型/流水线并行（本讲）的完整体系结构纵贯。你可以随时切换至本讲的“讲义精译版”对照原课件细节，或前往 [期中核心架构复盘与真题](../revision_exam1/) 串联检验全课程底层硬件与性能分析主线。
