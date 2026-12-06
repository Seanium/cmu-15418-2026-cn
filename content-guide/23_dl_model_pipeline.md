本精学指南面向 CMU 15-418 Lecture 23（模型并行与流水线并行），从**单卡显存容量墙**与**集群分级互连物理拓扑**出发，系统补全课件省略的矩阵分块代数证明、共轭反向通信推导、流水线调度甘特图与气泡/激活显存闭式公式，并将张量并行（TP）、流水线并行（PP）与数据并行（DP）映射到真实多机多卡硬件网络上，帮助你建立可直接用于千亿级大模型训练系统设计的量化直觉。

## 1. 系统栈定位：为什么单靠数据并行必然撞上“显存墙”？

在 Lecture 21 中，数据并行（DP）通过复制模型、切分批次，在前向与反向期间实现了零通信；但在现代大语言模型训练中，**单卡 HBM 容量成为第一道不可逾越的硬约束**。

以一个参数量 $\Phi = 70\text{B}$（$7 \times 10^{10}$）的 Transformer 模型在混合精度（BF16/FP16 参数与梯度 + FP32 Adam 优化器主权重与一/二阶矩）下的**静态显存占用**为例：

| 显存组件 | 数据类型 | 每参数字节数 | 70B 模型静态显存需求 |
| :--- | :---: | :---: | :---: |
| 模型权重（Model Weights） | BF16 / FP16 | $2\text{ B}$ | $140\text{ GB}$ |
| 权重梯度（Gradients） | BF16 / FP16 | $2\text{ B}$ | $140\text{ GB}$ |
| Adam 主权重副本（Master Weights） | FP32 | $4\text{ B}$ | $280\text{ GB}$ |
| Adam 一阶矩与二阶矩（$m, v$） | FP32 $\times 2$ | $8\text{ B}$ | $560\text{ GB}$ |
| **静态显存总计（不含激活值）** | — | **$16\text{ B}$** | **$1120\text{ GB}$（$1.12\text{ TB}$）** |

即便使用单卡 80 GB 显存的 NVIDIA H100，仅静态状态就超出了单卡容量 **14 倍**，更遑论长序列训练中动辄数百 GB 的前向中间激活张量。因此，系统必须把**模型状态本身切分到多张 GPU 上**——这正是本讲三大核心机制（跨算子模型并行、层内张量并行 TP、层间流水线并行 PP）在 15-418 并行计算体系中的根本使命。

![模型并行基本切分机制：将神经网络计算图划分为互不相交的子图部署至多卡，跨卡仅传输边界激活与激活梯度，消除参数梯度全局同步](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s04.png)

<div class="callout" markdown="1">
**体系结构视角贯通**：本讲并不是孤立的机器学习技巧，而是 15-418 前序核心原理在 AI 集群上的终极汇聚：
- **L05 GPU 微架构**：微批次过小会导致 GEMM 矩阵维度缩水，SM 占用率与 Tensor Core 算术强度崩塌；
- **L08 通信-计算比**：DP 通信正比于参数量，TP 通信正比于激活量，选择哪种并行由二者的通信-计算比决定；
- **L15 互连网络拓扑**：TP 依赖高带宽低延迟的节点内 NVLink/NVSwitch 集合通信，PP 仅需节点间点对点（P2P）InfiniBand 链路。
</div>

---

## 2. 推导一：数据并行 vs 张量并行的通信代价边界

考虑单个线性层（矩阵乘法）$y = W x$，其中权重矩阵 $W \in \mathbb{R}^{C_{\text{out}} \times C_{\text{in}}}$，输入矩阵 $x \in \mathbb{R}^{C_{\text{in}} \times B}$，输出矩阵 $y \in \mathbb{R}^{C_{\text{out}} \times B}$，$B$ 为全局批次大小（对 Transformer 而言即 $B = b \cdot s$，微批次数乘以序列长度）。

### 2.1 一般 $P$ 卡 Ring AllReduce / 集合通信量公式

在 $P$ 张 GPU 上，采用带宽最优的环形集合通信（Ring AllReduce / Ring AllGather / Ring ReduceScatter），对总元素量为 $N$ 的张量而言，每张卡的收发通信量（单位：元素数）为：
- **AllGather / ReduceScatter**：单卡发送量 = 单卡接收量 = $\frac{P-1}{P} N$；
- **AllReduce**（等价于 1 次 ReduceScatter + 1 次 AllGather）：单卡发送量 = 单卡接收量 = $2 \frac{P-1}{P} N$。

当 $P = 2$ 时，$\frac{P-1}{P} = \frac{1}{2}$，因此双卡系统上：
- AllGather / ReduceScatter 的全系统总传输量 = $2 \times \frac{1}{2} N = N$；
- AllReduce 的全系统总传输量 = $2 \times 2 \times \frac{1}{2} N = 2 N$。

将其代入课件（Slides 9–13）的三种线性层切分方案，立即得到完全严密的通信量对照表（以双卡 $P=2$ 全系统总传输元素数及 $P$ 卡单卡通信量并列呈现）：

| 并行策略 | 切分维度 | 前向通信 | 反向通信 | 梯度同步通信 | 双卡总通信量（课件口径） | $P$ 卡单卡通信量 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **数据并行（DP）** | 切分 $B$ | $0$ | $0$ | AllReduce($\nabla W$) | $2 C_{\text{out}} C_{\text{in}}$ | $2\frac{P-1}{P} C_{\text{out}} C_{\text{in}}$ |
| **张量并行（输出切分）** | 切分 $C_{\text{out}}$ | AllGather($x$) | ReduceScatter($\nabla x$) | $0$ | $2 B C_{\text{in}}$（前向 $B C_{\text{in}}$ + 反向 $B C_{\text{in}}$） | $2\frac{P-1}{P} B C_{\text{in}}$ |
| **张量并行（输出归约）** | 切分 $C_{\text{in}}$ | AllReduce($y$) | $0$ | $0$ | $2 B C_{\text{out}}$ | $2\frac{P-1}{P} B C_{\text{out}}$ |

> **关键细节辨析**：在“张量并行（输出切分）”中，若前一层已使每卡都持有完整复制的输入 $x$（如 Megatron-LM 第一层），则前向通信降为 $0$，反向传播仍需对 $\frac{\partial L}{\partial x} = \sum_{k=1}^{P} W_k^T \frac{\partial L}{\partial y_k}$ 执行一次 AllReduce（$2\frac{P-1}{P} B C_{\text{in}}$）；而在课件 Slide 10–11 中，假设前一层是数据并行（每卡仅持有 $B/P$ 份输入），因此前向需 AllGather($x$)（$\frac{P-1}{P} B C_{\text{in}}$），反向需 ReduceScatter($\nabla x$)（$\frac{P-1}{P} B C_{\text{in}}$），两者总通信量惊人地完全相等，均为 $2\frac{P-1}{P} B C_{\text{in}}$！

### 2.2 临界批次阈值 $B_{\text{crit}}$ 与 CNN 混合并行量化解释

直接比较 DP 与 TP 的单卡总通信量：

$$
\text{TP（输出切分）优于 DP} \iff B \cdot C_{\text{in}} < C_{\text{out}} \cdot C_{\text{in}} \iff B < C_{\text{out}}
$$

$$
\text{TP（输出归约）优于 DP} \iff B \cdot C_{\text{out}} < C_{\text{out}} \cdot C_{\text{in}} \iff B < C_{\text{in}}
$$

这个简洁的不等式直接解释了为什么 **CNN 必须采用“卷积层 DP + 全连接层 TP”的混合策略**（Slides 14–18）：

![CNN 典型视觉任务涵盖分类、检索、检测、分割、自动驾驶与合成，其底层算子由海量空间激活的卷积层与海量参数的全连接层构成](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s14.png)

- **卷积层**：一个卷积核权重大小仅为 $K_h \times K_w \times C_{\text{in}} \times C_{\text{out}}$（参数极少，约占总参数 5%），但有效“批次样本数”相当于 $B_{\text{eff}} = B \times H_{\text{out}} \times W_{\text{out}}$（乘以空间像素数，极大），因此满足 $B_{\text{eff}} \gg C_{\text{out}}, C_{\text{in}}$，**数据并行的通信量比张量并行低几个数量级**。
- **全连接层（如 VGG/AlexNet 的 `fc6/fc7`）**：空间维度已被展平，$C_{\text{in}}, C_{\text{out}}$ 高达 $4096 \sim 25088$（参数占 95%），而批次大小 $B$ 通常仅为数十到数百，满足 $B \ll C_{\text{in}}, C_{\text{out}}$，**张量并行传输激活的通信量远小于数据并行同步参数梯度**。

---

## 3. 推导二：Megatron-LM 列并行 + 行并行 FFN 与多头注意力证明

在 Transformer 中，单个 Layer 包含一个 **MLP（FFN）模块** 和一个 **Multi-Head Self-Attention（MHA）模块**。如果对每个线性层孤立地应用同一种张量切分，每层前后都必须同步激活张量，通信开销极其高昂。Megatron-LM 的核心突破在于通过**矩阵分块代数配对（Column-Parallel $\to$ Row-Parallel）**，让相邻两层的切分格式完全吻合，从而把整个 MLP 块的通信压缩为**前向 1 次 AllReduce + 反向 1 次 AllReduce**。

### 3.1 MLP 块分块矩阵乘法严格证明

设输入激活矩阵为 $X \in \mathbb{R}^{B \times H}$（此处遵循 Megatron-LM 论文与 Slide 29 的行向量惯例：$B = b \cdot s$ 为 token 总数，$H$ 为隐藏维度），第一层升维权重 $A \in \mathbb{R}^{H \times 4H}$，第二层降维权重 $B_{\text{mat}} \in \mathbb{R}^{4H \times H}$（为免与批次 $B$ 混淆，下文与公式中记为 $B$，语义由上下文唯一确定）。

完整 MLP 的前向数学定义（忽略 Dropout 掩码）为：

$$
Y = \text{GeLU}(X A) B
$$

现将计算分布到 $P = 2$ 张 GPU（推广至任意 $P$ 路张量并行完全同理）：
1. **第一层（Column-Parallel，按列切分 $A$）**：将 $A$ 沿列维度等分为两块：
   $$
   A = \begin{bmatrix} A_1 & A_2 \end{bmatrix}, \qquad A_1, A_2 \in \mathbb{R}^{H \times 2H}
   $$
   令两张 GPU 均持有完整输入 $X$，各自执行局部矩阵乘并紧接逐元素 $\text{GeLU}$：
   $$
   \text{GeLU}(X A) = \text{GeLU}\!\left(X \begin{bmatrix} A_1 & A_2 \end{bmatrix}\right) = \text{GeLU}\!\left(\begin{bmatrix} X A_1 & X A_2 \end{bmatrix}\right) = \begin{bmatrix} \text{GeLU}(X A_1) & \text{GeLU}(X A_2) \end{bmatrix}
   $$
   令 $Z_1 = \text{GeLU}(X A_1)$（驻留于 GPU 1），$Z_2 = \text{GeLU}(X A_2)$（驻留于 GPU 2）。注意**此步骤成立的充要条件是 $\text{GeLU}(\cdot)$ 为逐元素算子**（如果中间夹着跨特征维度的 LayerNorm 或 Softmax，则不能直接跳过通信！）。

2. **第二层（Row-Parallel，按行切分 $B$）**：将 $B$ 沿行维度等分为两块：
   $$
   B = \begin{bmatrix} B_1 \\ B_2 \end{bmatrix}, \qquad B_1, B_2 \in \mathbb{R}^{2H \times H}
   $$
   依据分块矩阵乘法展开：
   $$
   Y = \begin{bmatrix} Z_1 & Z_2 \end{bmatrix} \begin{bmatrix} B_1 \\ B_2 \end{bmatrix} = Z_1 B_1 + Z_2 B_2 = \underbrace{\text{GeLU}(X A_1) B_1}_{\text{GPU 1 本地计算 } Y_1} + \underbrace{\text{GeLU}(X A_2) B_2}_{\text{GPU 2 本地计算 } Y_2}
   $$
   两张 GPU 只需在第二层矩阵乘结束后执行**唯一一次 AllReduce（Sum）**，即可在两张 GPU 上同时得到完整的最终输出 $Y = Y_1 + Y_2$！

### 3.2 共轭通信算子对 $(f, g)$ 与反向传播证明

为什么反向传播也只需要**唯一一次 AllReduce**？这由链式法则下的共轭算子对 $(f, g)$ 严格决定：

- **输入端算子 $f$（放置在第一层之前）**：
  - **前向**：$X_1 = X, X_2 = X$（逻辑复制，因上一步输出 $X$ 已在各卡完全一致，实际为 **No-op 恒等映射 Identity**，零通信）。
  - **反向**：因为前向中 $X$ 被扇出（Fan-out）给了 GPU 1 和 GPU 2 两条分支，由多元微积分链式法则，回传给上一层的总输入梯度必须求和：
    $$
    \frac{\partial L}{\partial X} = \frac{\partial L}{\partial X_1} + \frac{\partial L}{\partial X_2} = \frac{\partial L}{\partial (X A_1)} A_1^T + \frac{\partial L}{\partial (X A_2)} A_2^T
    $$
    因此 $f$ 的反向传播是一次 **AllReduce（Sum）**！
- **输出端算子 $g$（放置在第二层之后）**：
  - **前向**：$Y = Y_1 + Y_2$，执行一次 **AllReduce（Sum）**。
  - **反向**：设后续损失对最终输出的梯度为 $\frac{\partial L}{\partial Y}$（因各卡后续计算一致，每张 GPU 上均已持有完整的 $\frac{\partial L}{\partial Y}$）。由加法求导法则 $\frac{\partial (Y_1 + Y_2)}{\partial Y_k} = I$，每张 GPU 获得的局部梯度恰好就是：
    $$
    \frac{\partial L}{\partial Y_1} = \frac{\partial L}{\partial Y}, \qquad \frac{\partial L}{\partial Y_2} = \frac{\partial L}{\partial Y}
    $$
    因此 $g$ 的反向传播是 **No-op 恒等映射 Identity**，零通信！
- **中间层梯度（GPU 1 与 GPU 2 完全本地独立，零通信）**：
  - GPU $k$ 本地算权重梯度：$\frac{\partial L}{\partial B_k} = Z_k^T \frac{\partial L}{\partial Y}$；
  - GPU $k$ 本地算激活梯度：$\frac{\partial L}{\partial Z_k} = \frac{\partial L}{\partial Y} B_k^T$；
  - GPU $k$ 本地反传 GeLU 并算 $\frac{\partial L}{\partial A_k} = X^T \left(\frac{\partial L}{\partial Z_k} \odot \text{GeLU}'(X A_k)\right)$；
  - GPU $k$ 本地算局部输入梯度 $\frac{\partial L}{\partial X_k} = \left(\frac{\partial L}{\partial Z_k} \odot \text{GeLU}'(X A_k)\right) A_k^T$，交由 $f$ 反向做一次 AllReduce！

### 3.3 ASCII 架构图：Megatron-LM MLP 与 MHA 张量并行数据流

```text
================== Megatron-LM MLP 块 (TP = 2) ==================
                 完整输入 X [B, H] (各卡一致)
                        │
                ┌───────┴───────┐
                │   算子 f      │  Forward: Identity (0 通信)
                │               │  Backward: AllReduce (1 次通信)
                └───┬───────┬───┘
          GPU 1     │       │     GPU 2
        ┌───────────▼──┐ ┌──▼───────────┐
        │ GEMM: X · A1 │ │ GEMM: X · A2 │   A = [A1 | A2] 列切分
        │  [B, 2H]     │ │  [B, 2H]     │
        └───────┬──────┘ └──────┬───────┘
        ┌───────▼──────┐ ┌──────▼───────┐
        │  GeLU (逐元素)│ │  GeLU (逐元素)│   0 通信！
        └───────┬──────┘ └──────┬───────┘
        ┌───────▼──────┐ ┌──────▼───────┐
        │ GEMM: Z1·B1  │ │ GEMM: Z2·B2  │   B = [B1 / B2] 行切分
        │  Y1 [B, H]   │ │  Y2 [B, H]   │
        └───────┬──────┘ └──────┬───────┘
                │   算子 g      │  Forward: AllReduce (1 次通信)
                │               │  Backward: Identity (0 通信)
                └───────┬───────┘
                        ▼
              完整输出 Y = Y1 + Y2 [B, H]  ──► Dropout / Residual

=========== Multi-Head Self-Attention 块 (TP = 2, h 个头) ===========
                 完整输入 X [B, H]
                        │
                     [算子 f]  (Fwd: Id / Bwd: AllReduce)
              ┌─────────┴─────────┐
            GPU 1 (Heads 0..h/2-1)  GPU 2 (Heads h/2..h-1)
              │ Q1, K1, V1 列切分    │ Q2, K2, V2 列切分
              │ Local Softmax Attn  │ Local Softmax Attn   (0 通信！)
              │ Local Out · Wo_1    │ Local Out · Wo_2     (Wo 行切分)
              └─────────┬─────────┘
                     [算子 g]  (Fwd: AllReduce / Bwd: Id)
                        ▼
               完整输出 Z [B, H]
```

**结论汇总**：每个完整的 Transformer Layer（1 个 MHA + 1 个 MLP），在 $P$ 路 Megatron 张量并行下：
- **前向传播总通信**：$2$ 次 AllReduce，每次传输规模 $B \cdot H$，单卡总通信量 $= 4 \frac{P-1}{P} B H$ 元素；
- **反向传播总通信**：$2$ 次 AllReduce，每次传输规模 $B \cdot H$，单卡总通信量 $= 4 \frac{P-1}{P} B H$ 元素；
- **单层总通信量**：$8 \frac{P-1}{P} B H$ 元素（BF16 下为 $16 \frac{P-1}{P} B H$ 字节），且这些通信**完全落在关键路径上**，每层必执行 4 次同步！

### 3.4 核心工程代码剖析：PyTorch 自定义 Autograd 算子实现

下面的精简代码展示了 Megatron-LM 中 `f` 与 `g` 共轭通信算子在 PyTorch 中的真实实现机理：

```python
import torch
import torch.distributed as dist

class _CopyToModelParallelRegion(torch.autograd.Function):
    """算子 f：前向恒等映射（0通信），反向执行 AllReduce 求和"""
    @staticmethod
    def forward(ctx, input_, tp_group):
        ctx.tp_group = tp_group
        return input_

    @staticmethod
    def backward(ctx, grad_output):
        # 必须 clone 或确保不破坏外部视图，对各卡局部输入梯度求和
        grad_input = grad_output.clone()
        dist.all_reduce(grad_input, op=dist.ReduceOp.SUM, group=ctx.tp_group)
        return grad_input, None

class _ReduceFromModelParallelRegion(torch.autograd.Function):
    """算子 g：前向执行 AllReduce 求和，反向恒等映射（0通信）"""
    @staticmethod
    def forward(ctx, input_, tp_group):
        output = input_.clone()
        dist.all_reduce(output, op=dist.ReduceOp.SUM, group=tp_group)
        return output

    @staticmethod
    def backward(ctx, grad_output):
        return grad_output, None

def megatron_mlp_forward(x, A_col_shard, B_row_shard, tp_group):
    # 1. 进入张量并行区：f (Fwd: Identity, Bwd: AllReduce)
    x_parallel = _CopyToModelParallelRegion.apply(x, tp_group)
    # 2. 列并行线性层 + 逐元素 GeLU（完全本地计算）
    z_shard = torch.nn.functional.gelu(torch.matmul(x_parallel, A_col_shard))
    # 3. 行并行线性层（完全本地计算）
    y_partial = torch.matmul(z_shard, B_row_shard)
    # 4. 退出张量并行区：g (Fwd: AllReduce, Bwd: Identity)
    y = _ReduceFromModelParallelRegion.apply(y_partial, tp_group)
    return y
```

<div class="callout" markdown="1">
**工程延伸——序列并行（Sequence Parallelism, Megatron-LM v3）**：在标准 Megatron TP 中，虽然 GEMM 内部被切分了，但 LayerNorm 和 Dropout 区域依然在每张卡上复制存储完整的 $[B, H]$ 激活张量。利用 AllReduce = ReduceScatter + AllGather 的数学恒等式，Megatron-LM v3 将算子 $g$ 改为 **ReduceScatter**（沿序列维度 $s$ 切分输出），在 LayerNorm/Dropout 处每张卡仅处理和缓存 $1/TP$ 长度的序列，进入下一个线性层前再用 **AllGather**（替代算子 $f$）还原完整激活。这一改动**总通信量完全不变**（ReduceScatter + AllGather = AllReduce），却把非 GEMM 区的冗余激活显存再削减了 $TP$ 倍！
</div>

---

## 4. 推导三：流水线并行调度、气泡率与峰值激活显存

当模型层数极深、即使跨卡做了层内张量并行仍放不下全部层时，需要沿深度将模型切分为 $P$ 个流水线阶段（Stages $0, 1, \dots, P-1$）。设一个 Mini-batch 被切分为 $M$ 个微批次（Micro-batches $1, \dots, M$），每个微批次在单个阶段上的前向耗时为 $t_f$，反向耗时为 $t_b$（通常对标准 Transformer 而言 $t_b \approx 2 t_f$，因为反向需同时算激活梯度与权重梯度）。

![GPipe 微批次流水线并行对比朴素模型并行：将 Mini-batch 拆分为 4 个微批次后，前向与反向得以跨 Worker 重叠执行，大幅压缩空转气泡](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s21.png)

### 4.1 严格推导四种调度的气泡率与峰值激活显存

#### （1）朴素模型并行（Naive Model Parallelism，$M = 1$）
整个迭代总时间 $T_{\text{naive}} = P(t_f + t_b)$，而单个阶段的有效计算时间仅为 $t_f + t_b$。因此：

$$
\text{BubbleFraction}_{\text{naive}} = \frac{(P - 1)(t_f + t_b)}{P(t_f + t_b)} = \frac{P - 1}{P}
$$

当 $P = 8$ 时，高达 **87.5%** 的 GPU 算力在空转。

#### （2）GPipe（All-Forward-All-Backward / Fill-Drain 调度）
- **时间线分析**：
  - 第 1 个微批次经过所有 $P$ 个阶段的前向传播耗时 $P t_f$；随后其余 $M - 1$ 个微批次以流水线节拍紧随完成，因此全部 $M$ 个微批次前向结束的时刻为 $(M + P - 1) t_f$。
  - 紧接着最后一个阶段（Stage $P-1$）启动反向传播：第 1 个反向微批次经 $P$ 个阶段回传至 Stage 0 耗时 $P t_b$，其余 $M - 1$ 个微批次依次完成，因此全部反向总耗时为 $(M + P - 1) t_b$。
  - **单次 Mini-batch 总时间**：
    $$
    T_{\text{GPipe}} = (M + P - 1)(t_f + t_b)
    $$
  - **单卡有效计算时间**：$T_{\text{ideal}} = M(t_f + t_b)$。
  - **单卡气泡总时间**：$T_{\text{bubble}} = T_{\text{GPipe}} - T_{\text{ideal}} = (P - 1)(t_f + t_b)$。
- **气泡率公式（区分两种常见口径）**：
  - **总时间气泡占比（Megatron / 系统吞吐口径）**：
    $$
    f_{\text{bubble}}^{\text{GPipe}} = \frac{T_{\text{bubble}}}{T_{\text{GPipe}}} = \frac{P - 1}{M + P - 1}
    $$
    硬件有效利用率 $= 1 - f_{\text{bubble}} = \frac{M}{M + P - 1}$。
  - **气泡/有效计算开销比（课件 Slide 22–23 口径）**：
    $$
    r_{\text{bubble}}^{\text{GPipe}} = \frac{T_{\text{bubble}}}{T_{\text{ideal}}} = \frac{P - 1}{M}
    $$
- **GPipe 的致命显存瓶颈——$O(M)$ 峰值激活显存**：
  由于 Stage 0 必须先连续跑完微批次 $1, 2, \dots, M$ 的前向，然后一直等到微批次 $M$ 在后端完成前向与反向传回，最后才依次释放激活，**Stage 0 必须同时在显存中保存全部 $M$ 个微批次的前向中间激活**！想要降低气泡率就必须增大 $M$（例如要求 $M \ge 4P$），但这又导致激活显存随 $M$ 线性爆炸，形成**“气泡率与显存占用的死结”**。

#### （3）同步 1F1B（PipeDream-Flush / Megatron 1F1B）——显存从 $O(M)$ 骤降至 $O(P)$
同步 1F1B（One-Forward-One-Backward）打破了“所有前向全跑完再跑反向”的僵化顺序，将每个阶段 $s \in \{0, 1, \dots, P-1\}$ 的执行严格划分为三个阶段：
1. **预热期（Warmup Phase）**：阶段 $s$ 连续执行 $P - 1 - s$ 个微批次的前向传播，以填满其下游所有阶段的流水线（注：Stage 0 预热 $P-1$ 个前向，Stage $P-1$ 预热 $0$ 个前向直接进入稳态）。
2. **稳态期（1F1B Steady-State Phase）**：一旦下游传回最早微批次的反向梯度，阶段 $s$ 立即进入**“执行 1 个新微批次前向 $\to$ 执行 1 个旧微批次反向（并立刻释放该旧微批次激活）”**的严格交替循环！
3. **排空期（Cooldown Phase）**：全部 $M$ 个前向完成后，阶段 $s$ 将剩余的 $P - 1 - s$ 个在途微批次依次执行反向并清空流水线，随后统一执行 Pipeline Flush 同步更新参数。

**关键性质严格证明**：
- **气泡率完全不变**：Stage $P-1$ 在微批次 $1$ 到达前的启动等待时间仍为 $(P-1) t_f$，整个迭代结束后流水线排空时间仍为 $(P-1) t_b$，总耗时仍为 $T_{\text{1F1B}} = (M + P - 1)(t_f + t_b)$，总时间气泡占比依然为：
  $$
  f_{\text{bubble}}^{\text{1F1B}} = \frac{P - 1}{M + P - 1}
  $$
- **峰值激活显存严格上界为 $O(P)$**：在 Warmup 结束进入 1F1B 稳态的瞬间，阶段 $s$ 上尚未完成反向的在途（In-flight）微批次数量达到峰值：
  $$
  N_{\text{in-flight}}^{\max}(s) = P - s \le P \qquad (\text{当 } M \ge P \text{ 时})
  $$
  在稳态期间，每新产生 1 份激活（1F），紧接着立刻销毁 1 份最老的激活（1B），在途激活数量**恒定锁死在 $P - s$，彻底与微批次数 $M$ 解耦！** 即使把 $M$ 增大到 $64$ 或 $128$ 以将气泡压到 5% 以下，Stage 0 的峰值激活显存始终只需容纳 $P$ 个微批次。

#### （4）异步 PipeDream：权重暂存（Weight Stashing）与版本陈旧性（Stale-Versioning）
原始异步 PipeDream 试图彻底取消每次 Mini-batch 结束时的 Pipeline Flush，让所有阶段永远停留在 1F1B 稳态（零气泡）。但取消 Flush 会立刻破坏梯度数学一致性：
- 设微批次 $k$ 在阶段 $s$ 执行前向时，权重版本为 $w_s^{(t)}$；
- 当该微批次流经后续阶段再反向回到阶段 $s$ 时，期间已有 $P - 1 - s$ 个更早微批次在阶段 $s$ 完成了反向并原地更新了权重，此时阶段 $s$ 的最新权重已变为 $w_s^{(t + P - 1 - s)}$；
- 若用新权重 $w_s^{(t + P - 1 - s)}$ 配合旧前向激活计算梯度，链式法则 $\frac{\partial L}{\partial w}$ 将发生错配导致发散。

为此 PipeDream 必须引入**权重暂存（Weight Stashing）**：阶段 $s$ 为每一个在途微批次单独保存其前向时的权重快照（共需在显存中维护 $P - s$ 份权重版本），反向时严格读取同一版本的权重。然而，该方案带来两大工程缺陷：
1. **显存开销倍增**：对大模型而言，Stage 0 保存 $P$ 份权重快照会严重侵占宝贵的 HBM 空间；
2. **梯度版本陈旧性（Stale-Versioning）**：更新量 $\nabla L(w^{(t)})$ 被施加到了 $w^{(t + \Delta)}$ 上，引入了延迟梯度噪声（Staleness $\Delta = P - 1 - s$），极易影响千亿级 LLM 预训练的收敛稳定性。因此，现代大模型框架（Megatron-LM、DeepSpeed）普遍采用**同步 1F1B** 或下面要推导的 **Interleaved 1F1B**。

#### （5）交错 1F1B（Interleaved 1F1B / 虚拟流水线阶段 $v$）
如何在**不引入异步陈旧权重、不增大 $M$、不减少 $P$** 的前提下，把同步流水线的气泡再砍掉数倍？Megatron-LM v2 提出了 **Interleaved 1F1B**（要求 $M$ 为 $P$ 的整数倍）：
- 不再让每张 GPU 持有连续的 $L / P$ 层，而是把整个模型切分为 $v \cdot P$ 个更小的**虚拟阶段（Virtual Pipeline Stages / Model Chunks）**，每张 GPU 持有 $v$ 个互不连续的小块（每块含 $\frac{L}{P \cdot v}$ 层）。例如 $P=4, v=2$ 时：
  - GPU 0 负责 Chunk 0（层 1–2）与 Chunk 4（层 9–10）；
  - GPU 1 负责 Chunk 1（层 3–4）与 Chunk 5（层 11–12）；以此类推。
- **气泡率严格推导**：
  - 每个小块的前向与反向耗时均缩小为原来的 $\frac{1}{v}$：即 $t_f' = \frac{t_f}{v}, \; t_b' = \frac{t_b}{v}$。
  - 在单个 Mini-batch 中，每张 GPU 需处理 $v \cdot M$ 个小块前向和 $v \cdot M$ 个小块反向，有效总计算时间不变：$(v M)(t_f' + t_b') = M(t_f + t_b)$。
  - 但流水线首尾的单个气泡步长缩小了 $v$ 倍！总气泡时间压缩为：
    $$
    T_{\text{bubble}}^{\text{interleaved}} = (P - 1)(t_f' + t_b') = \frac{P - 1}{v}(t_f + t_b)
    $$
  - 因此，**Interleaved 1F1B 的气泡占比大幅下降为**：
    $$
    f_{\text{bubble}}^{\text{interleaved}} = \frac{\frac{P - 1}{v}(t_f + t_b)}{M(t_f + t_b) + \frac{P - 1}{v}(t_f + t_b)} = \frac{P - 1}{v M + P - 1}
    $$
    对应的气泡/有效计算开销比（课件口径）缩小为 $\frac{P - 1}{v M}$——恰好缩减为标准 1F1B 的 $\frac{1}{v}$！
- **物理代价（No Free Lunch）**：微批次在每遍前向和反向中必须经过 $v \cdot P$ 次跨设备边界而非 $P$ 次，因此**点对点（P2P）激活通信量增加为原来的 $v$ 倍**；同时 Stage 0 的峰值激活显存略微上升（约增加 $1 + \frac{P-1}{P \cdot v}$ 倍内的微调）。

### 4.2 ASCII 甘特调度图：GPipe vs 同步 1F1B（$P = 4, M = 8$，假设 $t_b = 2 t_f$）

以下甘特图以 $1$ 格 $= t_f$ 为时间刻度，精确对比 $P = 4$ 阶段、$M = 8$ 微批次下 GPipe 与同步 1F1B 的调度差异（`F1` 表示微批次 1 的前向，占 1 格；`B1B1` 表示微批次 1 的反向，占 2 格；`..` 表示气泡空转）：

```text
================ (A) GPipe (Fill-Drain): 峰值激活 = M = 8 ================
Time:  0  1  2  3  4  5  6  7  8  9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32
S0 : |F1|F2|F3|F4|F5|F6|F7|F8|..|..|..|..|..|..|..|..|..|B1B1|B2B2|B3B3|B4B4|B5B5|B6B6|B7B7|B8B8|
S1 : |..|F1|F2|F3|F4|F5|F6|F7|F8|..|..|..|..|..|..|B1B1|B2B2|B3B3|B4B4|B5B5|B6B6|B7B7|B8B8|..|..|
S2 : |..|..|F1|F2|F3|F4|F5|F6|F7|F8|..|..|..|B1B1|B2B2|B3B3|B4B4|B5B5|B6B6|B7B7|B8B8|..|..|..|..|
S3 : |..|..|..|F1|F2|F3|F4|F5|F6|F7|F8|B1B1|B2B2|B3B3|B4B4|B5B5|B6B6|B7B7|B8B8|..|..|..|..|..|..|
     ▲                                                  ▲
     S0 在 t=8 时必须同时缓存全部 8 份激活 (F1..F8)，直到 t=17 才开始释放 B1！
     总耗时 = (M+P-1)(tf+tb) = 11 * 3 = 33 格；气泡 = (P-1)(tf+tb) = 9 格；气泡占比 = 9/33 = 27.3%

============== (B) 同步 1F1B (PipeDream-Flush): 峰值激活 = P = 4 ==============
Time:  0  1  2  3  4  5  6  7  8  9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32
S0 : |F1|F2|F3|F4|..|..|..|..|..|B1B1|F5|B2B2|F6|B3B3|F7|B4B4|F8|B5B5|B6B6|B7B7|B8B8|  <- 峰值在途=4 (F1..F4)
S1 : |..|F1|F2|F3|..|..|..|B1B1|F4|B2B2|F5|B3B3|F6|B4B4|F7|B5B5|F8|B6B6|B7B7|B8B8|..|  <- 峰值在途=3 (F1..F3)
S2 : |..|..|F1|F2|..|B1B1|F3|B2B2|F4|B3B3|F5|B4B4|F6|B5B5|F7|B6B6|F8|B7B7|B8B8|..|..|  <- 峰值在途=2 (F1..F2)
S3 : |..|..|..|F1|B1B1|F2|B2B2|F3|B3B3|F4|B4B4|F5|B5B5|F6|B6B6|F7|B7B7|F8|B8B8|..|..|  <- 峰值在途=1 (F1)
     |<--Warmup-->|<------------ 1F1B 稳态 (进 1 份激活，立刻退 1 份激活) ------------>|<--Cooldown-->|
     总耗时依然严格等于 33 格（气泡仍为 9 格 = 27.3%），但 S0 峰值激活显存直接减半（8 -> 4）！
```

### 4.3 激活重计算（Activation Recomputation / Gradient Checkpointing）

即便使用同步 1F1B 将在途微批次数压缩到 $P$，单卡内部仍可能承载 $L/P$ 个 Transformer 层。如果把每一层内部所有矩阵乘、Softmax、GeLU 的中间输出全部存下来，激活显存依然可能超出 HBM。

**激活重计算**采用经典的空间换时间策略：
- **标准重计算（Full Recomputation）**：前向传播时仅在每个 Transformer 层入口保存该层的输入张量（1 份大小为 $b \cdot s \cdot H$ 的检查点），丢弃层内所有中间激活；当反向传播执行到该层时，从入口检查点重新执行一次前向计算以现场恢复中间激活。
  - **显存收益**：将激活显存降低 $5\times \sim 10\times$（仅保留检查点）；若跨 $L$ 层每隔 $\sqrt{L}$ 层设检查点，激活显存从 $O(L)$ 降至 $O(\sqrt{L})$。
  - **计算代价**：原本完整前向 + 反向需要 $1\times$ 前向 FLOPs + $2\times$ 反向 FLOPs $= 3\times$ 前向 FLOPs；加入重计算后变为 $1 + 1 + 2 = 4\times$ 前向 FLOPs，总计算量仅增加 **33.3%**。
- **选择性激活重计算（Selective Recomputation, Megatron-LM v3）**：仅重计算“显存占用大但 FLOPs 极小”的算子（如 Attention 中的 $Q K^T$ 矩阵与 Softmax、Dropout、GeLU），而保留大尺寸线性层 GEMM 的激活，从而以 **$< 10\%$ 的额外计算开销**换取 **$> 70\%$ 的激活显存削减**。

---

## 5. 3D 混合并行与集群硬件物理拓扑映射

正如 Slide 25 所指出的，训练超大规模模型必须综合数据并行、张量模型并行与流水线模型并行，形成 DeepSpeed / Megatron-LM 标配的 **3D 并行（$N_{\text{GPU}} = \text{TP} \times \text{PP} \times \text{DP}$）**。

![数据并行、模型并行与流水线并行的优缺点综合对比：工业级大模型训练必须融合多维并行策略](/assets/images/23_parallel_deep_learning_model_pipeline_parallel_s25.png)

### 5.1 TP vs PP vs DP 通信特征与硬件拓扑映射全景表

决定 3D 并行维度如何映射到物理机器的**第一铁律**是：**将通信频率最高、延迟最敏感、带宽需求最大的并行维度，放置在物理带宽最高、跳数最少的互连层级上！**

| 对比维度 | 张量并行（TP） | 流水线并行（PP） | 数据并行（DP / ZeRO） |
| :--- | :--- | :--- | :--- |
| **切分对象** | 单层算子内部权重矩阵（列/行切分） | 模型深度上的连续网络层（阶段切分） | 全局训练数据批次（Mini-batch） |
| **核心通信原语** | AllReduce（或 ReduceScatter + AllGather） | 点对点 P2P `Send` / `Recv` | AllReduce（或 ZeRO 的 ReduceScatter + AllGather） |
| **单迭代通信频次** | **极高**（每层前向 2 次 + 反向 2 次，且每个微批次都触发） | **中等**（仅在相邻阶段边界每个微批次收发 1 次） | **极低**（每整个 Mini-batch 仅 1 次，可跨微批次累积） |
| **通信-计算重叠潜力** | **极难**（强数据依赖，直接阻塞下一算子） | **中等**（可用异步 P2P 通信与相邻计算部分隐藏） | **极佳**（反向传播逐层算出梯度时即可后台流水 AllReduce 隐藏） |
| **单次通信数据量** | $O(b \cdot s \cdot H)$（随序列长度与隐层宽线性增长） | $O(b \cdot s \cdot H)$（单张边界激活张量，体量最小） | $O(\Phi_{\text{stage}})$（当前阶段的全部参数梯度） |
| **对静态显存缩减** | 权重/梯度/优化器均降至 $1/\text{TP}$ | 权重/梯度/优化器均降至 $1/\text{PP}$ | 标准 DP 不减显存；ZeRO-1/2/3 可逐步切分优化器/梯度/权重 |
| **对激活显存缩减** | 切分 GEMM 激活（配 SP 后全面降至 $1/\text{TP}$） | 将层数切至 $1/\text{PP}$，但 1F1B 需暂存最多 $\text{PP}$ 个在途微批次 | 无（各副本独立处理不同样本） |
| **推荐物理互连层级** | **单机节点内 NVLink / NVSwitch**（如 H100 单卡双向 **900 GB/s**） | **跨节点 InfiniBand / RoCE P2P**（如 400 Gbps = **50 GB/s**） | **跨节点 Fat-Tree InfiniBand 集合网络**（充分利用重叠隐藏延迟） |
| **典型工程取值上限** | 通常 $\text{TP} \le 8$（严格限制在单节点 GPU 数以内，避免跨机 AllReduce） | $\text{PP} \in [2, 16]$（受气泡率与微批次数 $M$ 制约） | $\text{DP}$ 可扩展至数十～数百（受全局 Batch Size 收敛上限制约） |

### 5.2 ASCII 3D 集群物理拓扑映射图（64 卡 = 8 节点 × 8 卡，`TP=8, PP=4, DP=2`）

```text
======================= 64-GPU 集群 3D 并行物理映射 =======================
配置: 8 个物理节点 (Node 0..7)，每节点 8 张 GPU，节点内全互联 NVSwitch (900 GB/s)
映射: TP = 8 (节点内)  ×  PP = 4 (跨 4 个节点)  ×  DP = 2 (2 组独立流水线副本)

      ┌─── DP Replica 0 (Nodes 0..3) ───┐     ┌─── DP Replica 1 (Nodes 4..7) ───┐
      │                                 │     │                                 │
Stage 0: [ Node 0: GPU 0..7 (TP=8) ] ◄══╪═════╪══► [ Node 4: GPU 0..7 (TP=8) ]  │
      │      ▲ NVLink 900 GB/s          │ DP  │      ▲ NVLink 900 GB/s          │
      │      │ (P2P IB Send/Recv)       │All- │      │ (P2P IB Send/Recv)       │
      │      ▼                          │Red. │      ▼                          │
Stage 1: [ Node 1: GPU 0..7 (TP=8) ] ◄══╪═════╪══► [ Node 5: GPU 0..7 (TP=8) ]  │
      │      │ (P2P IB Send/Recv)       │     │      │ (P2P IB Send/Recv)       │
      │      ▼                          │     │      ▼                          │
Stage 2: [ Node 2: GPU 0..7 (TP=8) ] ◄══╪═════╪══► [ Node 6: GPU 0..7 (TP=8) ]  │
      │      │ (P2P IB Send/Recv)       │     │      │ (P2P IB Send/Recv)       │
      │      ▼                          │     │      ▼                          │
Stage 3: [ Node 3: GPU 0..7 (TP=8) ] ◄══╪═════╪══► [ Node 7: GPU 0..7 (TP=8) ]  │
      └─────────────────────────────────┘     └─────────────────────────────────┘
       ▲ 同列跨节点: PP 通信 (InfiniBand P2P，仅传边界激活)
       ▲ 同行跨副本: DP 通信 (InfiniBand AllReduce，仅在 Mini-batch 末尾同步对应同编号 GPU)
```

<div class="callout" markdown="1">
**核心调优诊断法则（Checklist）**：
1. **永远优先把 TP 放在节点内 NVLink 上**：一旦 $\text{TP}$ 跨越机间 InfiniBand（带宽骤降 $10\times \sim 18\times$），每层 4 次串行关键路径 AllReduce 会瞬间把 GPU 算力利用率拖垮至 30% 以下。
2. **用 `PP` 填满单模型所需的跨节点显存**：若单机 8 卡（$\text{TP}=8$）放不下模型权重与激活，则引入跨节点 $\text{PP}$；搭配 **同步 1F1B / Interleaved 1F1B** 与 **选择性激活重计算**，保持 $M \ge 4 \cdot \text{PP}$ 以将气泡压至 20% 以下。
3. **剩余全部集群卡数分配给 `DP`（搭配 ZeRO-1/2）**：用 $\text{DP}$ 换取线性吞吐扩展，且每组 $\text{DP}$ 仅在对应同 Stage、同 TP Rank 的 GPU 之间做后台重叠梯度同步。
</div>

---

## 6. 深度推导与工程计算自测题

{% details 自测题 1：Megatron-LM 张量并行在 H100 NVLink 上的通信开销与计算-通信比量化 %}
**题目**：
考虑一个隐藏维度 $H = 8192$、前馈隐层宽度 $4H = 32768$ 的标准 Transformer 层，训练采用 BF16（每元素 $2$ 字节），单微批次局部 Token 数为 $B = b \cdot s = 4096$，在单节点 $\text{TP} = 8$ 张 NVIDIA H100 GPU 上运行 Megatron-LM 张量并行（每卡 NVLink 单向有效带宽 $BW = 400\text{ GB/s}$，FP16/BF16 Tensor Core 有效算力 $C_{\text{eff}} = 600\text{ TFLOPS}$）。
1. 计算该单个 Transformer 层在**前向传播**中的**总浮点计算量**（仅计入 QKV 投影、输出投影 $W_o$ 与双层 MLP，忽略 Attention 点积项 $O(s^2 H)$），并计算分配到每张 GPU 上的前向计算时间 $T_{\text{comp}}$；
2. 利用 Ring AllReduce 公式计算每张 GPU 在该层**前向传播**中的通信时间 $T_{\text{comm}}$；
3. 计算前向通信耗时占前向总耗时（$T_{\text{comp}} + T_{\text{comm}}$）的比例；若将 $\text{TP}=8$ 强行跨机部署在单向带宽仅 $40\text{ GB/s}$ 的 InfiniBand 上，该通信占比会恶化到多少？

**解答**：

**第 1 步：单层前向 FLOPs 与单卡计算时间**
- 单个矩阵乘法 $[B, M] \times [M, N]$ 的浮点运算量为 $2 B M N$（乘加各算 1 次 FLOP）。
- Attention 线性投影部分（$W_Q, W_K, W_V, W_o$ 共 4 个 $H \times H$ 矩阵）：
  $$
  \text{FLOPs}_{\text{attn\_proj}} = 4 \times (2 B H^2) = 8 B H^2
  $$
- MLP 部分（$A \in \mathbb{R}^{H \times 4H}$ 与 $B_{\text{mat}} \in \mathbb{R}^{4H \times H}$）：
  $$
  \text{FLOPs}_{\text{mlp}} = 2 \times (2 B \cdot H \cdot 4H) = 16 B H^2
  $$
- 单层前向总计算量 $= 24 B H^2$。代入 $B = 4096, H = 8192$：
  $$
  \text{FLOPs}_{\text{total}} = 24 \times 4096 \times 8192^2 = 24 \times 2^{12} \times 2^{26} = 24 \times 2^{38} \approx 6.597 \times 10^{12}\text{ FLOPs} = 6.60\text{ TFLOPs}
  $$
- 均分到 $\text{TP} = 8$ 张 GPU 上，每卡前向计算量为 $6.597 / 8 = 0.8246\text{ TFLOPs}$。
- 单卡有效算力 $600\text{ TFLOPS}$ 下，前向计算时间：
  $$
  T_{\text{comp}} = \frac{0.8246\text{ TFLOPs}}{600\text{ TFLOP/s}} \approx 1.374\text{ ms}
  $$

**第 2 步：每张 GPU 的前向通信时间**
- Megatron-LM 每个 Transformer 层前向需执行 **$2$ 次 AllReduce**（MHA 输出 1 次 + MLP 输出 1 次），每次张量大小为 $B \cdot H \cdot 2\text{ B}$：
  $$
  V_{\text{tensor}} = 4096 \times 8192 \times 2\text{ B} = 67,108,864\text{ B} = 64\text{ MiB} \approx 0.0671\text{ GB}
  $$
- 对于 $P = 8$ 的 Ring AllReduce，单次 AllReduce 每卡单向发送量 $= 2 \frac{P-1}{P} V_{\text{tensor}} = 2 \times \frac{7}{8} \times 0.0671\text{ GB} \approx 0.1174\text{ GB}$。
- 2 次 AllReduce 的单卡总发送量 $= 2 \times 0.1174 = 0.2349\text{ GB}$。
- 在 $400\text{ GB/s}$ NVLink 上，前向通信时间：
  $$
  T_{\text{comm}}^{\text{NVLink}} = \frac{0.2349\text{ GB}}{400\text{ GB/s}} \approx 0.587\text{ ms}
  $$

**第 3 步：通信占比对比（NVLink vs 跨机 IB）**
- **节点内 NVLink（400 GB/s）**：
  $$
  \frac{T_{\text{comm}}}{T_{\text{comp}} + T_{\text{comm}}} = \frac{0.587}{1.374 + 0.587} \approx \mathbf{29.9\%}
  $$
  （这也是为何即便在 H100 上，TP 也很少超过 8，且往往配合异步通信融合优化。）
- **跨机 InfiniBand（40 GB/s，带宽降为 1/10）**：
  $T_{\text{comm}}^{\text{IB}} = 5.87\text{ ms}$，通信占比飙升至：
  $$
  \frac{5.87}{1.374 + 5.87} \approx \mathbf{81.0\%}
  $$
  超过 80% 的时间都浪费在等待跨机 AllReduce 上！这定量证明了 **TP 绝不应轻易跨节点扩展** 的工程黄金准则。
{% enddetails %}

{% details 自测题 2：GPipe vs 同步 1F1B vs Interleaved 1F1B 的气泡率与峰值激活显存计算 %}
**题目**：
某系统使用 $P = 8$ 级流水线并行训练一个 $L = 64$ 层的 Transformer 模型，每个全局 Mini-batch 切分为 $M = 16$ 个微批次。假设单个微批次经过 1 个 Transformer 层所需缓存的前向激活显存为 $0.25\text{ GB}$（已开启选择性重计算）。请分别计算以下三种调度在 **Stage 0** 上的：
(a) 总时间气泡占比 $f_{\text{bubble}}$；
(b) 硬件有效计算利用率 $U = 1 - f_{\text{bubble}}$；
(c) Stage 0 的峰值激活显存占用（单位：GB）。
1. **GPipe（Fill-Drain）**；
2. **同步 1F1B（PipeDream-Flush）**；
3. **Interleaved 1F1B（虚拟流水线阶段数 $v = 4$，每卡持 4 个不连续的 2 层 Chunk）**，并指出其跨卡 P2P 通信量的变化倍数。

**解答**：

每张卡（包括 Stage 0）总共承载的层数为 $L / P = 64 / 8 = 8$ 层，因此**每 1 个完整经过 Stage 0 所有 8 层的微批次**占用激活显存为 $8 \times 0.25\text{ GB} = 2.0\text{ GB}$。

**1. GPipe（Fill-Drain）**
- (a) 气泡占比：
  $$
  f_{\text{bubble}}^{\text{GPipe}} = \frac{P - 1}{M + P - 1} = \frac{8 - 1}{16 + 8 - 1} = \frac{7}{23} \approx \mathbf{30.4\%}
  $$
- (b) 硬件利用率：$U = \frac{16}{23} \approx \mathbf{69.6\%}$。
- (c) 峰值激活显存：Stage 0 必须同时缓存全部 $M = 16$ 个微批次的 8 层激活：
  $$
  \text{Mem}_{\text{GPipe}} = 16 \times 2.0\text{ GB} = \mathbf{32.0\text{ GB}}
  $$

**2. 同步 1F1B（PipeDream-Flush）**
- (a) 气泡占比：与 GPipe 完全相同，仍为 $\frac{7}{23} \approx \mathbf{30.4\%}$。
- (b) 硬件利用率：仍为 $\mathbf{69.6\%}$。
- (c) 峰值激活显存：Stage 0 最多仅有 $P = 8$ 个在途微批次（Warmup 7 个 + 稳态第 8 个入队后立刻弹出第 1 个）：
  $$
  \text{Mem}_{\text{1F1B}} = P \times 2.0\text{ GB} = 8 \times 2.0\text{ GB} = \mathbf{16.0\text{ GB}}
  $$
  **激活显存直接减半（$32\text{ GB} \to 16\text{ GB}$）**，且若未来将 $M$ 增至 64，GPipe 会飙升至 $128\text{ GB}$ 导致 OOM，而同步 1F1B 依然稳稳停留在 $16.0\text{ GB}$！

**3. Interleaved 1F1B（$v = 4$）**
- (a) 气泡占比：
  $$
  f_{\text{bubble}}^{\text{interleaved}} = \frac{P - 1}{v M + P - 1} = \frac{7}{4 \times 16 + 7} = \frac{7}{71} \approx \mathbf{9.86\%}
  $$
- (b) 硬件利用率：$U = \frac{64}{71} \approx \mathbf{90.14\%}$（利用率跃升超 20 个百分点！）。
- (c) 峰值激活显存与通信代价：
  - 每个小块（Chunk）仅含 $2$ 层（激活 $0.5\text{ GB}$）。按照 Megatron-LM v2 理论边界，Interleaved 1F1B 相比标准 1F1B 的激活显存开销增加因子为 $\left(1 + \frac{P-1}{P \cdot v}\right) = 1 + \frac{7}{32} \approx 1.219$，因此 Stage 0 峰值激活显存约为 $16.0 \times 1.219 \approx \mathbf{19.5\text{ GB}}$（仅小幅增加 $3.5\text{ GB}$）。
  - **通信代价**：由于每个微批次需要环绕 $v = 4$ 轮流水线，点对点（P2P）跨机激活传输总量**增加为原来的 $4$ 倍**。只要节点间 InfiniBand 带宽足以在单 Chunk 计算时间内完成异步 P2P 传输，该 $4\times$ 通信增长即可被有效隐藏。
{% enddetails %}

{% details 自测题 3：为 175B 模型在 128 卡集群上设计 3D 混合并行与显存预算验证 %}
**题目**：
你需要在 16 个计算节点、共 128 张 80 GB H100 GPU（每节点 8 卡 NVSwitch 互联，节点间 400 Gbps InfiniBand 互联）上从零预训练一个 $\Phi = 175\text{B}$ 参数的大语言模型（层数 $L = 96$），采用混合精度 BF16 + FP32 Adam（静态状态总计 $16\text{ B/param}$）。假设单卡需要为激活值、NCCL 通信缓冲区与显存碎片预留至少 **$20\text{ GB}$** 空间（即静态模型状态每卡不得超过 $60\text{ GB}$），且集群总 Mini-batch 设为 $G = 1024$ 个序列，每张卡的微批次大小为 $b = 1$ 个序列。
1. 请设计合理的 $(\text{TP}, \text{PP}, \text{DP})$ 3D 并行配比（不使用 ZeRO-3，仅使用标准 3D 并行）；
2. 核算每张 GPU 上的静态显存占用，验证是否满足 $\le 60\text{ GB}$ 约束，并核查每个流水线阶段承载的层数是否整除；
3. 计算每个数据并行副本所分配的微批次数 $M$，并分别求出使用同步 1F1B 与 Interleaved 1F1B（$v=2$）时的流水线气泡占比。

**解答**：

**第 1 步：确定静态显存所需的最小模型并行总度（$\text{TP} \times \text{PP}$）**
- 175B 模型静态总显存需求：
  $$
  \text{Mem}_{\text{static}}^{\text{total}} = 175 \times 10^9 \times 16\text{ B} = 2800\text{ GB}
  $$
- 单卡静态显存上限为 $60\text{ GB}$，因此至少需要的模型并行总切分度为：
  $$
  \text{TP} \times \text{PP} \ge \left\lceil \frac{2800}{60} \right\rceil = 47
  $$
- **硬件拓扑映射决策**：
  - 首先将 $\text{TP}$ 满配到节点内 NVSwitch：$\mathbf{\text{TP} = 8}$；
  - 于是需要 $\text{PP} \ge \lceil 47 / 8 \rceil = 6$。同时，$\text{PP}$ 必须整除模型层数 $L = 96$ 且最好是 2 的幂次以便整除集群节点数 16，取 $\mathbf{\text{PP} = 8}$（满足 $8 \mid 96$ 且 $8 \mid 16$，总模型并行度 $\text{TP} \times \text{PP} = 64$）；
  - 剩余卡数分配给数据并行：
    $$
    \mathbf{\text{DP} = \frac{128}{8 \times 8} = 2}
    $$
- **最终 3D 并行方案**：$(\text{TP}=8, \; \text{PP}=8, \; \text{DP}=2)$，映射为 2 组完全对称的 8 节点流水线副本。

**第 2 步：显存预算与层数整除验证**
- 每张 GPU 静态显存占用：
  $$
  \text{Mem}_{\text{static}}^{\text{per-GPU}} = \frac{2800\text{ GB}}{8 \times 8} = \mathbf{43.75\text{ GB}} \le 60\text{ GB} \quad (\checkmark \text{ 留出 } 36.25\text{ GB 充裕空间给激活与缓冲区})
  $$
- 每流水线阶段层数：$L / \text{PP} = 96 / 8 = \mathbf{12\text{ 层}}$（严格整除，负载均衡）。

**第 3 步：微批次数 $M$ 与流水线气泡占比核算**
- 全局 Mini-batch $G = 1024$ 均分到 $\text{DP} = 2$ 个数据并行副本，每个副本处理 $512$ 个序列。由于微批次大小 $b = 1$，因此每条流水线的微批次数为：
  $$
  M = \frac{G}{\text{DP} \cdot b} = \frac{1024}{2 \times 1} = \mathbf{512}
  $$
  （若为降低单步延迟将 $b$ 提至 $4$ 以打满 Tensor Core，则 $M = 128$；以下分别给出 $M = 128$ 这一典型实战微批次下的结果，以及 $M = 512$ 的结果）：
- 当 $b = 1, M = 512$ 时：
  - 同步 1F1B 气泡占比：$\frac{P-1}{M+P-1} = \frac{7}{512 + 7} = \mathbf{1.35\%}$；
  - Interleaved 1F1B（$v = 2$，每 Chunk 6 层）气泡占比：$\frac{7}{2 \times 512 + 7} = \mathbf{0.68\%}$。
- 当工程上取 $b = 4$（提升单卡 GEMM 效率）使 $M = 128$ 时：
  - 同步 1F1B 气泡占比：$\frac{7}{128 + 7} = \mathbf{5.19\%}$；
  - Interleaved 1F1B（$v = 2$）气泡占比：$\frac{7}{256 + 7} = \mathbf{2.66\%}$。
- 由此可见，在 128 卡规模上，$(\text{TP}=8, \text{PP}=8, \text{DP}=2)$ 兼具极佳的单卡显存余量、极低的流水线气泡与零跨机 TP 通信，是高度平衡的工业级 3D 并行配置。（若进一步叠加 ZeRO-1 优化器状态切分，静态显存还可继续下降，从而将 $\text{PP}$ 降至 4、$\text{DP}$ 升至 4，进一步提升通信隐藏能力。）
{% enddetails %}
