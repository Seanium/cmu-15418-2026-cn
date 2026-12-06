在 CMU 15-418 / 15-618 的课程体系中，Lecture 21（并行深度学习 I：数据并行与梯度通信）将前半学期逐层建立的底层硬件与并行系统原理——[Lecture 05 GPU 架构与 CUDA 编程](../05_cuda_programming/)、[Lecture 08 通信开销与数据局部性](../08_progperf2/)、[Lecture 09 并行性能量化分析](../09_p_analysis/)、[Lecture 15 片上与集群互连网络](../15_interconnects/)、[Lecture 16 同步原语与屏障实现](../16_synchronization/) 与 [Lecture 20C 硬件专用化与领域加速](../20_specialization_csd/)——汇聚到当代最具代表性的超大规模分布式负载：**深度神经网络（DNN）多卡与多机训练**。本讲围绕数据并行的三大物理与统计瓶颈展开硬核推导，并为下一讲 [Lecture 23 模型并行与流水线并行](../23_dl_model_pipeline/) 埋下必然伏笔。

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">维度 1 · 集合通信与 α-β 带宽下界</div>
    <p>拆解 Parameter Server 的中心化网卡坍塌，用 α-β 模型严格证明 Ring AllReduce 的带宽最优性，并定量剖析 Ring、Tree 与 Butterfly 的临界交叉点。</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">维度 2 · 反向重叠与梯度分桶工程</div>
    <p>建立逐层计算-通信重叠的充要条件，揭示小张量逐个归约引发的启动延迟爆炸，推导 PyTorch DDP 逆序梯度分桶的最优桶大小闭式解。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">维度 3 · 显存墙与 ZeRO / FSDP 切分</div>
    <p>精确核算混合精度 Adam 的 16Ψ / 20Ψ 字节账本，系统剖析 ZeRO Stage 1/2/3 与 PyTorch FSDP 如何在仅 1.0×–1.5× 通信量下消除跨卡显存冗余。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">维度 4 · 陈旧梯度、长尾与大 Batch 墙</div>
    <p>数学证明有界陈旧性异步 SGD 的步长萎缩与方差膨胀，用顺序统计量解析 Backup Workers 削峰机制，并推导出纯数据并行的统计扩展天花板。</p>
  </div>
</div>

---

## 一、核心脉络与第一性原理直觉

### 1.1 DNN 训练的数学本质：为何数据并行在数学上严格成立？

从计算图视角看，深度神经网络是由**张量**（Tensor，即 $n$ 维数组）与**张量代数算子**（Tensor Algebra Operator，如卷积、矩阵乘 GEMM、归一化与激活函数）组成的有向无环图（Slides 2–4）。以最基础的监督学习形式为例，模型参数向量 $w$ 对样本 $x_i$ 产生预测值 $\hat{y}_i$（如二分类逻辑回归 $\hat{y}_i = \sigma(w^\top x_i) = \frac{1}{1 + e^{-w^\top x_i}}$），总体训练目标为最小化经验风险与正则项之和：

$$L(w) = \frac{1}{n}\sum_{j=1}^{n} l\big(y_j, \hat{y}_j(x_j; w)\big) + \lambda \|w\|_2^2$$

每次迭代由严格的**三阶段闭环**构成（Slides 5–8）：

1. **前向传播**（Forward Propagation）：将当前批次样本依次送入网络算子，计算预测输出与损失标量 $L(w)$，同时缓存各层中间激活值（Activations）供反向求导使用。
2. **反向传播**（Backward Propagation）：沿计算图逆序应用链式法则，计算损失对每一层可训练参数的梯度 $\frac{\partial L(w)}{\partial w_l}$。
3. **权重更新**（Weight Update）：沿着负梯度方向更新模型权重：

$$w_{t+1} = w_t - \gamma \nabla L(w_t) = w_t - \frac{\gamma}{n}\sum_{j=1}^{n} \nabla L_j(w_t)$$

<div class="intuition-box" markdown="1">
<div class="box-label">第一性原理直觉 · 数据并行的数学基石</div>

为什么可以放心地把一个大小为 $n$ 的 Mini-batch 切分到 $N$ 张 GPU 上并行算梯度？根本原因在于**梯度的线性可加性、结合律与交换律**：

$$\frac{1}{n}\sum_{j=1}^{n} \nabla L_j(w_t) = \frac{1}{N}\sum_{k=1}^{N} \left(\frac{1}{n/N}\sum_{j \in \mathcal{B}_k} \nabla L_j(w_t)\right)$$

只要所有 GPU 在本轮迭代开始时持有**完全一致的参数快照 $w_t$**，各卡只需独立处理互不相交的微批次 $\mathcal{B}_k$，最后对局部平均梯度做一次全局求平均（AllReduce），所得到的更新结果在实数域上与单卡运行大 Batch $n$ **数学完全等价**（仅存在浮点加法非严格结合律导致的 $10^{-7}$ 级舍入差异）。
</div>

### 1.2 数据并行三步执行模型与三大系统瓶颈全景

在标准**数据并行**（Data Parallelism, DP）模式下，训练过程分解为三个清晰步骤（Slide 9）：（1）将全局训练批次均匀切分为 $N$ 份微批次分发给各卡；（2）每张 GPU 维护一份**完整的模型副本**，独立执行前向与反向计算得到局部梯度；（3）通过跨卡**梯度聚合**（Gradients Aggregation）同步全局平均梯度并一致更新本地权重。

![图 21-1：数据并行（Data Parallelism）三阶段架构图（Slide 9）。训练数据集按批次切分至 N 张 GPU，每卡持有一份完整 ML Model 副本独立完成局部前向与反向梯度计算，最后经由 Gradients Aggregation 模块跨卡归约梯度。](/assets/images/21_parallel_deep_learning_data_parallel_s09.png)

这套看似“天然并行”的方案，一旦跨出单卡走向数十至数千张 GPU 的大规模集群，会立刻撞上三堵硬墙——这三堵墙正是本讲全部系统创新的出发点：

| 系统瓶颈 | 物理与数学根源 | 失效症状 | 本讲核心破局方案 |
| :--- | :--- | :--- | :--- |
| **通信带宽墙** | 每步迭代必须同步全部 $M$ 字节梯度，中心化汇聚流量随卡数 $N$ 线性爆炸 | 通信占比飙升至 50% 以上，算力利用率断崖下跌 | 去中心化 **Ring / Double-Tree AllReduce** + **反向梯度分桶重叠** |
| **显存容量墙** | 每卡完整复制参数、梯度与 FP32 优化器状态，模型状态高达 $16\Psi \sim 20\Psi$ 字节 | 17.2B / 175B 参数模型远超单卡 32 GB / 80 GB HBM 容量，直接 OOM | **ZeRO Stage 1 / 2 / 3** 与 **PyTorch FSDP** 零冗余状态切分 |
| **同步尾延迟与收敛墙** | 同步屏障受制于木桶最慢节点 $\max_i T_i$；盲目异步引入陈旧梯度；全局 Batch 超出临界噪声尺度 | 集群抖动拖慢整机；异步训练掉点发散；大 Batch 边际加速归零 | **Backup Workers** 顺序统计量削峰 + **Linear Scaling / Warmup / LARS** + 转向 [Lecture 23 模型并行](../23_dl_model_pipeline/) |

---

## 二、梯度聚合通信体系与 $\alpha$-$\beta$ 严格推导

要像体系结构工程师一样严格比较不同梯度聚合协议，绝不能只看“全网总传输字节数”，必须引入并行通信分析的黄金标准——**$\alpha$-$\beta$ 通信模型**（Hockney Model）。设节点间支持全双工链路（可同时以带宽 $B$ 发送与接收），单次点对点发送 $S$ 字节消息的耗时为：

$$T_{\text{p2p}}(S) = \alpha + \frac{S}{B} = \alpha + \beta S$$

其中 $\alpha$ 为**单跳固定启动延迟**（涵盖软件栈调度、RDMA / NVLink 握手与信号传播时间，典型值 $2\text{--}20\,\mu\text{s}$），$B$ 为单节点**有效单向网络注入带宽**（单位 Byte/s），$\beta = 1/B$ 为每字节传输时间。下文统一记单份完整梯度张量的大小为 $M$ 字节（若参数量为 $\Psi$、单参数占 $s$ 字节，则 $M = s\Psi$），集群规模为 $N$ 个 Worker。

### 2.1 Parameter Server 的中心化带宽坍塌

**参数服务器**（Parameter Server, PS；Slides 10–12）是最早的分布式训练架构：所有 Worker 计算完局部梯度 $\Delta p_k$ 后推送（Push）给 PS，PS 累加 $\Delta p = \sum_{k=1}^N \Delta p_k$ 完成一次全局权重更新，再由各 Worker 拉取（Pull）新权重。

用 $\alpha$-$\beta$ 模型严格量化两种部署拓扑的瓶颈耗时：

1. **PS 共置于某台工作节点**（共 $N$ 节点，1 节点兼任 PS，其余 $N-1$ 节点为纯 Worker）：
   - **Push 阶段**：$N-1$ 个外部 Worker 同时涌向 PS，PS 单一入站网卡被迫串行吸收 $(N-1)M$ 字节，耗时 $T_{\text{push}} = \alpha + \frac{(N-1)M}{B}$。
   - **Pull 阶段**：PS 单一出站网卡必须串行发送 $(N-1)M$ 字节的新权重，耗时 $T_{\text{pull}} = \alpha + \frac{(N-1)M}{B}$。
   - **端到端耗时**：
     $$T_{\text{PS, colocated}} = 2\alpha + 2(N - 1)\frac{M}{B}$$
2. **PS 为独立专用服务器**（独立于 $N$ 个 Worker 之外）：PS 需收发全部 $N$ 份梯度与权重，瓶颈耗时为：
   $$T_{\text{PS, dedicated}} = 2\alpha + 2N\frac{M}{B}$$

**核心结论**：即便把参数均匀切分到 $P$ 台 PS 服务器上，单台 PS 的带宽瓶颈仍为 $O\!\left(\frac{N}{P}\frac{M}{B}\right)$。只要集群规模 $N$ 增长快于 PS 数量 $P$，中心节点网卡必然过载。只有当 $P = N$（即**每一张 GPU 自己充当 $1/N$ 参数的服务器，彻底消除中心节点**）时，带宽项才可能摆脱 $N$ 的束缚——这正是去中心化集合通信 **AllReduce** 的本质来源。

### 2.2 带宽最优算法：Ring AllReduce 数学证明与 4-GPU 硬件时序追踪

最朴素的去中心化思路是 **Naïve AllReduce**（Slide 14）：每个 Worker 直接把本地全部 $M$ 字节广播给其余 $N-1$ 个 Worker。全网总通信量高达 $N(N-1)M = O(N^2 M)$，单节点发送 $(N-1)M$ 字节，带宽项依然是 $O(NM/B)$，可扩展性与 PS 一样糟糕。

**Ring AllReduce**（Slides 15–21）通过“逻辑成环 + 梯度切片流水”彻底打破了这一魔咒：将 $N$ 块 GPU 组织为单向环 $P_0 \to P_1 \to \cdots \to P_{N-1} \to P_0$，把长度为 $M$ 字节的梯度均分为 $N$ 个连续切片（Chunk），每个切片大小为 $M/N$ 字节，分两阶段执行：

1. **阶段一：Reduce-Scatter（归约-散射，严格执行 $N-1$ 步）**
   - 在每一步 $t \in \{0, 1, \dots, N-2\}$，每个节点 $P_i$ 向顺时针下游 $P_{(i+1)\bmod N}$ 发送 1 个切片（$M/N$ 字节），同时从上游 $P_{(i-1)\bmod N}$ 接收 1 个切片并与本地对应切片做逐元素累加。
   - 经过 $N-1$ 步后，**每张 GPU 恰好独自持有 1 个切片的完整全局求和结果**，其余切片仍为不完整的中间和。
   - 耗时：$T_{\text{RS}} = (N - 1)\!\left(\alpha + \frac{M}{NB}\right) = (N - 1)\alpha + \frac{N - 1}{N}\frac{M}{B}$。

2. **阶段二：All-Gather（全收集，严格执行 $N-1$ 步）**
   - 每个节点把自己刚刚算出的“全局求和切片”沿环发送给下游；下游收到后直接**覆盖**本地旧分片，并在下一步继续接力转发。
   - 再经过 $N-1$ 步，每张 GPU 集齐全部 $N$ 个全局求和切片，所有节点状态完全一致。
   - 耗时：$T_{\text{AG}} = (N - 1)\!\left(\alpha + \frac{M}{NB}\right) = (N - 1)\alpha + \frac{N - 1}{N}\frac{M}{B}$。

合并两阶段，得到 **Ring AllReduce 的精确时间公式**：

<div class="formula-card" markdown="1">
<div class="box-label">核心定理 · Ring AllReduce 通信耗时与带宽最优性下界</div>

$$T_{\text{Ring}} = T_{\text{RS}} + T_{\text{AG}} = 2(N - 1)\alpha + 2\frac{N - 1}{N}\frac{M}{B}$$

**信息论带宽下界证明**：在 $N$ 节点执行长度为 $M$ 字节的 AllReduce 时，任意 1 字节的最终输出都是全部 $N$ 个节点本地值的函数。对于任一节点，它最初只知道全部 $M$ 字节中自己那一份贡献，却必须最终获得包含其余 $N-1$ 个节点贡献的完整 $M$ 字节结果。从全局看，每份 $M$ 字节要汇聚到各自归约负责人处，全网至少需要传递 $(N-1)M$ 字节（对应每节点平均发送 $\frac{N-1}{N}M$ 字节用于 Reduce-Scatter）；归约完成后，每份结果尚缺其余 $N-1$ 个节点的副本，全网又至少需要传递 $(N-1)M$ 字节（对应每节点平均发送 $\frac{N-1}{N}M$ 字节用于 All-Gather）。

因此，**任何 AllReduce 算法的单节点带宽项都不可能低于 $2\frac{N-1}{N}\frac{M}{B}$**。Ring AllReduce 精确命中该理论下界，且当 $N \to \infty$ 时，单卡带宽耗时收敛为常数 **$2M/B$，与 GPU 数量 $N$ 完全无关**！
</div>

#### 4-GPU Ring AllReduce 逐步硬件时序追踪

设 $N = 4$ 张 GPU（`G0, G1, G2, G3`），梯度切分为 4 个切片 `[0], [1], [2], [3]`。记 $g_k^{(i)}$ 为 `Gi` 上第 $k$ 个切片的本地初始梯度，$S_k = \sum_{i=0}^{3} g_k^{(i)}$ 为第 $k$ 个切片的全局求和结果：

```text
物理/逻辑全双工环： G0 ──▶ G1 ──▶ G2 ──▶ G3 ──▶ G0   (每步每条链路并行发 M/4 字节)

==================== Phase 1: Reduce-Scatter (N-1 = 3 步) ====================
初始状态 (t=0):
  G0: [ g0^(0),     g1^(0),     g2^(0),     g3^(0)     ]
  G1: [ g0^(1),     g1^(1),     g2^(1),     g3^(1)     ]
  G2: [ g0^(2),     g1^(2),     g2^(2),     g3^(2)     ]
  G3: [ g0^(3),     g1^(3),     g2^(3),     g3^(3)     ]

Step 1: G0→G1 发[0], G1→G2 发[1], G2→G3 发[2], G3→G0 发[3] (收到后累加)
  G0: [ g0^(0),     g1^(0),     g2^(0),     g3^(0+3)   ]
  G1: [ g0^(0+1),   g1^(1),     g2^(1),     g3^(1)     ]
  G2: [ g0^(2),     g1^(1+2),   g2^(2),     g3^(2)     ]
  G3: [ g0^(3),     g1^(3),     g2^(2+3),   g3^(3)     ]

Step 2: G0→G1 发[3], G1→G2 发[0], G2→G3 发[1], G3→G0 发[2] (收到后累加)
  G0: [ g0^(0),     g1^(0),     g2^(0+2+3), g3^(0+3)   ]
  G1: [ g0^(0+1),   g1^(1),     g2^(1),     g3^(0+1+3) ]
  G2: [ g0^(0+1+2), g1^(1+2),   g2^(2),     g3^(2)     ]
  G3: [ g0^(3),     g1^(1+2+3), g2^(2+3),   g3^(3)     ]

Step 3: G0→G1 发[2], G1→G2 发[3], G2→G3 发[0], G3→G0 发[1] (收到后累加)
  G0: [ g0^(0),     *S1*,       g2^(0+2+3), g3^(0+3)   ]  ◀ G0 持有切片[1]全局和 S1
  G1: [ g0^(0+1),   g1^(1),     *S2*,       g3^(0+1+3) ]  ◀ G1 持有切片[2]全局和 S2
  G2: [ g0^(0+1+2), g1^(1+2),   g2^(2),     *S3*       ]  ◀ G2 持有切片[3]全局和 S3
  G3: [ *S0*,       g1^(1+2+3), g2^(2+3),   g3^(3)     ]  ◀ G3 持有切片[0]全局和 S0

==================== Phase 2: All-Gather (N-1 = 3 步) =======================
Step 4: G0→G1 发S1, G1→G2 发S2, G2→G3 发S3, G3→G0 发S0 (收到后直接覆盖)
  G0: [ *S0*,  *S1*,  ...,   ...  ]
  G1: [ ...,   *S1*,  *S2*,  ...  ]
  G2: [ ...,   ...,   *S2*,  *S3* ]
  G3: [ *S0*,  ...,   ...,   *S3* ]

Step 5: G0→G1 发S0, G1→G2 发S1, G2→G3 发S2, G3→G0 发S3
  G0: [ *S0*,  *S1*,  ...,   *S3* ]
  G1: [ *S0*,  *S1*,  *S2*,  ...  ]
  G2: [ ...,   *S1*,  *S2*,  *S3* ]
  G3: [ *S0*,  ...,   *S2*,  *S3* ]

Step 6: G0→G1 发S3, G1→G2 发S0, G2→G3 发S1, G3→G0 发S2
  G0: [ *S0*,  *S1*,  *S2*,  *S3* ]  ✔ 全局同步完成
  G1: [ *S0*,  *S1*,  *S2*,  *S3* ]  ✔ 全局同步完成
  G2: [ *S0*,  *S1*,  *S2*,  *S3* ]  ✔ 全局同步完成
  G3: [ *S0*,  *S1*,  *S2*,  *S3* ]  ✔ 全局同步完成
```

### 2.3 Naïve、Ring、Tree 与 Butterfly 的全景量化权衡

课件 Slides 22–27 提出了关键思考题：**Parameter Server、Ring AllReduce 与朴素 Tree AllReduce 的全网总通信量都是约 $2NM$，为什么大消息场景下 Ring 远比 Tree 和 PS 高效？而千卡集群小消息场景下为什么反而要切回 Tree？**

核心答案在于区分**全网总通信量**（Total Traffic）与**关键路径延迟**（Critical-Path Latency）：

- **Parameter Server**：虽然全网总字节也是 $2(N-1)M$，但全部流量在单一 PS 网卡上**完全串行化**，关键路径带宽项恶化为 $2(N-1)M/B$。
- **朴素 Tree AllReduce**（Slides 22–23）：节点排成深度为 $\log_2 N$ 的二叉树。自底向上聚合 $\log_2 N$ 轮、自顶向下广播 $\log_2 N$ 轮，树中共有 $N-1$ 条边，每条边上下各传一次 $M$ 字节，故全网总流量也是 $2(N-1)M \approx 2NM$。但在不分块流水的前提下，每层必须等整份 $M$ 字节收齐才能上传，关键路径存在 $2\log_2 N$ 次串行整向量传输，带宽项放大为 $2(\log_2 N)M/B$，且内部非叶节点既收又发，叶子节点在树顶计算期间大量空闲。
- **朴素 Butterfly AllReduce**（Slides 24–25）：基于蝶形/超立方体网络，经过 $\log_2 N$ 轮两两交换并本地规约即一步到位，延迟步数仅 $(\log_2 N)\alpha$（全表最低），但每轮都交换完整 $M$ 字节，全网总流量达 $NM\log_2 N$，单节点带宽项为 $(\log_2 N)M/B$。
- **Ring AllReduce**：$N$ 条链路在全部 $2(N-1)$ 步中**100% 满载均衡工作**，关键路径带宽项压低到最优 $2\frac{N-1}{N}\frac{M}{B}$；但代价是**固定启动延迟项 $2(N-1)\alpha$ 随节点数 $N$ 线性增长**！

| 集合通信算法 | 全网总通信字节 | 关键路径延迟项 | 关键路径带宽项 | 工程适用区间与工业界演进 |
| :--- | :---: | :---: | :---: | :--- |
| **Parameter Server（共置）** | $2(N-1)M$ | $2\alpha$ | $2(N-1)\frac{M}{B}$ | 仅适合极小集群或极度稀疏的推荐系统 Embedding 表 |
| **Naïve AllReduce** | $N(N-1)M$ | $(N-1)\alpha$ 或 $\alpha$ | $(N-1)\frac{M}{B}$ | 仅限 $N \le 4$ 且具备全互联 NVSwitch 的极小张量 |
| **Ring AllReduce** | $2(N-1)M$ | $2(N-1)\alpha$ | $2\frac{N-1}{N}\frac{M}{B}$ | **大消息、中小集群带宽最优**；$N$ 上千时 $2(N-1)\alpha$ 延迟爆炸 |
| **朴素 Tree AllReduce** | $2(N-1)M$ | $2(\log_2 N)\alpha$ | $2(\log_2 N)\frac{M}{B}$ | 延迟对数级优异，但不分块流水导致带宽利用率低 |
| **双二叉树（NCCL Double-Binary Tree）** | $2(N-1)M$ | $2(\log_2 N)\alpha$ | $\approx 2\frac{M}{B}$ | 将数据平分至两棵互补二叉树（在树 A 是叶子则在树 B 是内部节点）流水传输，兼得 $O(\log N)$ 延迟与满带宽 |
| **朴素 Butterfly** | $NM\log_2 N$ | $(\log_2 N)\alpha$ | $(\log_2 N)\frac{M}{B}$ | 极小消息延迟最低，大消息带宽浪费 $\log_2 N$ 倍 |
| **Rabenseifner（递归减半-加倍）** | $2(N-1)M$ | $2(\log_2 N)\alpha$ | $2\frac{N-1}{N}\frac{M}{B}$ | Reduce-Scatter 每次减半、All-Gather 每次加倍，理论上同时命中延迟与带宽双下界（要求 $N=2^k$ 且无拥塞全对分带宽） |

令 $T_{\text{Ring}} = T_{\text{Tree, naive}}$，可直接解出 Ring 战胜朴素 Tree 的**临界消息大小 $M^*$**：

$$M^* = \frac{N - 1 - \log_2 N}{\log_2 N - \frac{N-1}{N}} \cdot \alpha B$$

当消息字节数 $M < M^*$ 时，Ring 的 $2(N-1)\alpha$ 跳数开销反超带宽优势。因此 **NVIDIA NCCL 2.4+** 在运行时依据 $(M, N)$ 与机内/机间拓扑，在 **Ring** 与 **Double-Binary Tree** 之间动态自动切换——并在高维互连或万卡集群上叠加 **分层 AllReduce**（机内 NVLink 先 Reduce-Scatter $\to$ 机间 InfiniBand 执行归约 $\to$ 机内 All-Gather）。

### 2.4 反向计算-通信重叠与梯度分桶（Gradient Bucketing）代码剖析

即使采用带宽最优的 Ring AllReduce，如果等到整个反向传播彻底结束再发起通信，单步迭代时间仍为严格串行求和：

$$T_{\text{iter, no-overlap}} = T_{\text{fwd}} + T_{\text{bwd}} + T_{\text{AllReduce}} + T_{\text{opt}}$$

跨节点训练时，$T_{\text{AllReduce}}$ 常占单步耗时的 $30\% \sim 60\%$。要将通信从关键路径中抹去，核心在于利用反向传播的**天然数据依赖结构**。

设网络有 $L$ 层（从输入层 $1$ 到输出层 $L$）。反向传播按 $l = L, L-1, \dots, 1$ 逆序执行：第 $l$ 层同时产出传给浅层的激活梯度 $\frac{\partial L}{\partial a_{l-1}}$ 与本层权重梯度 $g_l = \frac{\partial L}{\partial W_l}$。关键事实是：**$g_l$ 一旦算出，后续所有反向层 $1 \dots l-1$ 完全不依赖它**！因此可立刻通过独立的 CUDA 通信流（NCCL Stream）异步发起跨卡归约，同时计算流继续执行第 $l-1$ 层反向算子。

- **逐层局部隐藏充分条件**：第 $l$ 层通信必须在第 $l-1$ 层反向计算结束前完成，即 $T_{\text{comm}, l} \le T_{\text{bwd}, l-1}$。
- **全局流水线隐藏充要条件**：除最浅层（第 1 层）无后续反向计算可掩盖外，所有后缀通信均不积压的条件为：

$$\sum_{l=k}^{L} T_{\text{comm}, l} \le \sum_{l=k-1}^{L-1} T_{\text{bwd}, l}, \qquad \forall\, k \in \{2, \dots, L\}$$

#### 为什么不能逐个张量发起 AllReduce？——梯度分桶（Gradient Bucketing）

一个 96 层 Transformer 拥有超过 1,000 个独立参数张量（含大量仅几 KB 的 Bias 与 LayerNorm 参数）。如果对每个参数张量单独触发一次 Ring AllReduce，固定启动延迟将暴增 $K$ 倍达到 $K \cdot 2(N-1)\alpha$，且每个小切片 $S/N$ 远低于临界点 $M^*$，NIC / NVLink 带宽利用率暴跌。

**PyTorch DDP 的解法是逆序梯度分桶**：按参数在反向传播中就绪的逆序，把相邻小梯度连续打包进容量为 $S_b$ 字节的连续缓冲区（默认 `bucket_cap_mb = 25`），共划分 $K_b = \lceil M / S_b \rceil$ 个桶 $B_0, B_1, \dots, B_{K_b-1}$：

```text
时间轴 ──────────────────────────────────────────────────────────────────────────▶

Compute Stream: [ Forward ] [ Bwd B_0 ] [ Bwd B_1 ] [ Bwd B_2 ] [ Bwd B_3 ] [Opt]
                                 │           │           │           │        ▲
                                 ▼ (ready)   ▼ (ready)   ▼ (ready)   ▼ (ready)│
NCCL Comm Stream:                [ AllReduce B_0 ][ AllReduce B_1 ][ AR B_2 ][ AR B_3 ]
                                                                             ▲──────▲
                                                                       无法隐藏的尾暴露通信
                                                                         T_exposed(B_3)
```

桶大小 $S_b$ 存在精确的**双段最优权衡**：

- **若 $S_b$ 过小**（$T_{\text{comm}}(S_b) > T_{\text{bwd}}(S_b)$）：桶数 $K_b = M / S_b$ 激增，累计启动延迟 $\frac{M}{S_b} \cdot 2(N-1)\alpha$ 撑爆通信流，陷入通信排队阻塞，甚至比不分桶还慢。
- **若 $S_b$ 过大**（$T_{\text{comm}}(S_b) \le T_{\text{bwd}}(S_b)$）：前 $K_b - 1$ 个桶全部被计算隐藏，但最后一个桶 $B_{K_b-1}$ 必须等整个反向彻底算完才能发出，其暴露耗时 $T_{\text{exposed}} = 2(N-1)\alpha + 2\frac{N-1}{N}\frac{S_b}{B}$ 随 $S_b$ 线性增大。
- **理论最优桶大小 $S_b^*$**：恰落在两段交界点 $T_{\text{comm}}(S_b^*) = T_{\text{bwd}}(S_b^*)$ 处！工程上取略大于 $S_b^*$ 的值（通常 $16\text{--}64\text{ MB}$），既抵御各层算力不均，又确保每跳消息 $S_b/N$ 吃满网络带宽。

下面给出 PyTorch DDP 结合**梯度累积**（Gradient Accumulation）的标准高性能代码路径，重点观察 `no_sync()` 如何避免冗余通信：

```python
import torch
import torch.distributed as dist
from torch.nn.parallel import DistributedDataParallel as DDP

# 1. 初始化 NCCL 通信后端并封装 DDP（默认 bucket_cap_mb=25 逆序分桶）
dist.init_process_group(backend="nccl")
model = DDP(
    model.cuda(local_rank),
    device_ids=[local_rank],
    bucket_cap_mb=25,            # 控制逆序梯度分桶容量 S_b
    gradient_as_bucket_view=True # 直接将 .grad 指向桶缓冲区，省去一次显存拷贝与额外显存
)

# 2. 梯度累积循环：仅在最后一个微步触发跨卡 AllReduce
accum_steps = 4
optimizer.zero_grad(set_to_none=True)

for micro_idx, (x, y) in enumerate(micro_batches):
    is_last_micro = (micro_idx == accum_steps - 1)
    # 关键：前 accum_steps - 1 步关闭 DDP 自动归约钩子，将通信频率压低 accum_steps 倍！
    sync_ctx = model.no_sync() if not is_last_micro else contextlib.nullcontext()
    with sync_ctx:
        loss = criterion(model(x), y) / accum_steps
        loss.backward()  # 仅在 is_last_micro=True 时，每填满 25 MB 桶即异步触发 NCCL AllReduce

optimizer.step()
```

---

## 三、显存容量墙与 ZeRO 零冗余优化器深度拆解

数据并行把计算按 $N$ 路并行加速，却在显存维度上呈现出**零扩展性**（Zero Memory Scaling）：无论集群有 8 张卡还是 1,024 张卡，标准 DDP 都在每张 GPU 上完整复制一整套模型参数、梯度与优化器状态（Slides 29–31）。

### 3.1 大模型显存爆炸：混合精度 Adam 字节级账本

回顾课件 Slides 30–31 的经典大模型演进表，当参数规模从 BERT-Large 跃升至 Turing-NLG 与 GPT-3 时，单卡显存瞬间崩盘：

| 模型 | 参数量 $\Psi$ | 层数 | 隐藏维度 | 相对计算量 | 模型状态显存（$16\Psi$ 口径） | 单卡硬件对照（V100 32G / A100 80G） |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **BERT-Large** | $0.32\text{ B}$ | 24 | 1,024 | $1\times$ | $5.12\text{ GB}$ | V100 / A100 轻松装入 |
| **GPT-2** | $1.5\text{ B}$ | 48 | 1,600 | $4.7\times$ | $24\text{ GB}$ | V100 16G OOM；V100 32G 紧绷 |
| **Turing-NLG** | $17.2\text{ B}$ | 78 | 4,256 | $54\times$ | $275\text{ GB}$ | V100 / A100 全部 **OOM** |
| **GPT-3** | $175\text{ B}$ | 96 | 12,288 | $547\times$ | $2,800\text{ GB}$ | 需要超过 35 张 80G 卡才能仅存模型状态 |

为什么一个 1B 参数（若只看 FP16 权重仅 2 GB）的模型，训练时模型状态竟需要 16 GB 甚至 20 GB 显存？根源在于现代大模型普遍采用**混合精度训练**（FP16 / BF16 前反向矩阵乘 + FP32 主权重更新）与 **Adam 自适应优化器**（Kingma & Ba, 2014；Slides 33–41）：

| 状态张量 | 存储精度 | 每参数字节数 | 存在原因与硬件约束 |
| :--- | :---: | :---: | :--- |
| **工作参数**（FP16/BF16 Weights） | FP16 / BF16 | $2$ | 喂给 Tensor Core 执行高吞吐低精度前向/反向 GEMM |
| **低精度梯度**（FP16/BF16 Gradients） | FP16 / BF16 | $2$ | 反向传播输出并与 AllReduce 带宽对齐 |
| **FP32 主权重**（Master Parameters） | FP32 | $4$ | FP16 仅 10 位尾数，极小梯度更新 $\eta g$ 加到权重上会直接舍入丢失（下溢） |
| **Adam 一阶动量**（Momentum $m_t$） | FP32 | $4$ | 维护梯度指数移动平均，需高精度防止累计漂移 |
| **Adam 二阶方差**（Variance $v_t$） | FP32 | $4$ | 维护梯度平方指数移动平均，分母开方对数值精度高度敏感 |
| **FP32 梯度副本**（可选持久缓冲） | FP32 | $4$（或 $0$） | 部分框架（如课件 Slide 40–41 展示的 DeepSpeed 早期实现）维护持久 FP32 梯度副本；现代融合内核就地转 FP32 更新，不单占持久显存 |

<div class="callout" markdown="1">

**严格对齐课件中的两种显存口径**（$16\Psi$ vs $20\Psi$）

记 FP32 优化器状态总字节数为 $K\Psi$，则单卡模型状态总显存统一写为 **$4\Psi + K\Psi$ 字节**：

- **ZeRO 原论文与课件 Slide 30 口径（$K = 12$）**：不含持久 FP32 梯度副本，总计 $2\Psi + 2\Psi + 12\Psi = \mathbf{16\Psi}$ 字节。核对 Slide 30 表格：$0.32 \times 16 = 5.12\text{ GB}$、$1.5 \times 16 = 24\text{ GB}$、$17.2 \times 16 = 275.2\text{ GB}$、$175 \times 16 = 2800\text{ GB}$，精确吻合！
- **课件 Slide 41 讲解口径（$K = 16$）**：计入独立 FP32 梯度缓冲，总计 $2\Psi + 2\Psi + 16\Psi = \mathbf{20\Psi}$ 字节（即 Slide 41 所写“1B 参数模型 $\to$ 20 GB/GPU”）。

**切勿遗漏的剩余显存**：上述 $16\Psi / 20\Psi$ **不包含**输入微批次、前向缓存的**激活值**（Activations，随 batch size、序列长度与层数膨胀，常用 Activation Checkpointing 以重计算换显存）、CUDA 上下文与通信临时缓冲区，以及显存分配器碎片。
</div>

### 3.2 ZeRO Stage 1 / 2 / 3 与 PyTorch DDP / FSDP 映射全景

微软 DeepSpeed 提出的 **ZeRO**（Zero Redundancy Optimizer；Rajbhandari et al., 2020；Slides 42–80）给出了一条震撼系统的第一性原理洞见：**在数据并行中，$N$ 张 GPU 各自独立执行完全相同的 Adam 参数更新，是纯粹的计算与显存双重冗余！** 与其每张卡都保存全套模型状态，不如把三块状态按 $1/N$ 切分到 $N$ 张 GPU 上，在需要计算时按需通信拼装，从而**在不改变任何数学优化语义的前提下，将模型状态显存最高压缩 $N$ 倍**。

- **ZeRO Stage 1（$P_{os}$，切分优化器状态，Slides 43–67）**：每张 GPU 仍保留完整 FP16 参数与完整 FP16 梯度，但**只持有 $1/N$ 份 FP32 优化器状态**（主权重、动量、方差）。前向与反向正常运行；归约得到平均梯度后，每张 GPU **仅用 Adam 更新自己负责的那 $1/N$ 份 FP32 权重**，写回本地 FP16 权重切片，最后执行一次 **All-Gather** 把所有卡的新 FP16 参数同步完整。课件 Slide 67 指出，17.2B 的 Turing-NLG 正是依靠 ZeRO Stage 1 + Megatron-LM 成功训练。
- **ZeRO Stage 2（$P_{os+g}$，切分优化器状态 + 梯度，Slides 68–73）**：进一步发现——既然每张 GPU 在更新阶段只用到自己负责的那 $1/N$ 份梯度，反向传播中为何要留着其余 $\frac{N-1}{N}$ 的梯度占满显存？于是 Stage 2 在反向传播**每算完一层**就立即执行一次 **Reduce-Scatter**（课件 Slides 69–70 以两卡示意为逐层 AllReduce 后丢弃非负责分片），**仅负责更新该层参数的 GPU 保留归约后的梯度，非负责卡当场释放该层梯度显存**！

![图 21-2：ZeRO Stage 2 反向传播中逐层归约与即时释放梯度示意（Slide 70）。反向传播刚算出某层梯度即触发跨卡归约，随后仅负责该层权重更新的 GPU 保留梯度（图中右侧 GPU1），非负责卡立即释放对应梯度显存。](/assets/images/21_parallel_deep_learning_data_parallel_s70.png)

![图 21-3：ZeRO Stage 2 反向传播完成后的双卡显存分布（Slide 73）。16 层 Transformer 的梯度（橙色）与 FP32 优化器状态（绿色）被完美一分为二：GPU0 仅保存前 8 层，GPU1 仅保存后 8 层，跨卡冗余彻底清零。](/assets/images/21_parallel_deep_learning_data_parallel_s73.png)

- **ZeRO Stage 3（$P_{os+g+p}$ / PyTorch FSDP `FULL_SHARD`，全状态切分，Slides 75–80）**：连 FP16 模型参数本身也按 $1/N$ 切分到各卡（如 Slides 76–79 中 Conv1 权重 $W_1$ 仅常驻 GPU1，Conv2 权重 $W_2$ 仅常驻 GPU2）。
  - **前向阶段**：执行某层前，持有该层权重分片的 GPU 通过 **All-Gather / Broadcast** 将完整权重临时汇聚到所有卡；该层前向矩阵乘一结束，**非拥有卡立刻丢弃临时权重释放显存**。
  - **反向阶段**：逆序执行到该层前，再次 **All-Gather** 临时拼齐完整权重，算出激活梯度与权重梯度后，立刻丢弃非本地权重，并对权重梯度执行 **Reduce-Scatter**，各卡只保留自己负责的 $1/N$ 梯度切片用于本地 Adam 更新。

下表将 ZeRO 三个阶段与工业界 **PyTorch DDP / FSDP** 策略精准对齐（记 FP16 单参数占 2 字节，参数总量 $\Psi$，忽略趋近于 1 的 $\frac{N-1}{N}$ 因子）：

| 并行方案（DeepSpeed / PyTorch 映射） | 切分对象 | 单卡模型状态显存（字节） | 每步单卡集合通信分解 | 单卡总通信字节（FP16） | 相对 DDP 通信倍数 |
| :--- | :--- | :---: | :--- | :---: | :---: |
| **Baseline DP / PyTorch DDP** | 无（全复制） | $2\Psi + 2\Psi + K\Psi$ | 反向：1 次 AllReduce（= 1 RS + 1 AG） | $2\Psi + 2\Psi = 4\Psi$ | $1.0\times$ |
| **ZeRO Stage 1**（$P_{os}$） | 优化器状态 | $2\Psi + 2\Psi + \frac{K\Psi}{N}$ | 反向：1 次 RS 梯度<br>更新后：1 次 AG 新参数 | $2\Psi + 2\Psi = 4\Psi$ | **$1.0\times$** |
| **ZeRO Stage 2 / FSDP `SHARD_GRAD_OP`**（$P_{os+g}$） | 优化器状态 + 梯度 | $2\Psi + \frac{(2+K)\Psi}{N}$ | 反向逐层：1 次 RS 梯度并释放<br>更新后：1 次 AG 新参数 | $2\Psi + 2\Psi = 4\Psi$ | **$1.0\times$** |
| **ZeRO Stage 3 / FSDP `FULL_SHARD`**（$P_{os+g+p}$） | 优化器状态 + 梯度 + 参数 | $\frac{(4+K)\Psi}{N}$ | 前向逐层：1 次 AG 参数（用完即弃）<br>反向逐层：1 次 AG 参数 + 1 次 RS 梯度 | $2\Psi + 2\Psi + 2\Psi = 6\Psi$ | **$1.5\times$** |

<div class="intuition-box" markdown="1">
<div class="box-label">核心洞察 · 为什么 ZeRO-1 和 ZeRO-2 是“零通信增量”的免费午餐？</div>

回顾第二节的 Ring AllReduce 分解：一次标准 DDP 的 AllReduce，物理上恰好等于 **1 次 Reduce-Scatter（$2\Psi$ 字节）+ 1 次 All-Gather（$2\Psi$ 字节）**。

- 在标准 DDP 中，这两步连续发生在反向传播阶段，把同一份梯度归约并广播给所有卡；
- 在 ZeRO-1 / ZeRO-2 中，反向传播**把 AllReduce 劈成两半**：先只做前半截 **Reduce-Scatter**（各卡只拿自己负责的 $1/N$ 归约梯度），在本地独立跑完 $1/N$ 的 Adam 更新后，再做后半截 **All-Gather** 把更新后的 FP16 参数拼完整！

通信总量纹丝不动（依然是 $1.0\times$），却直接把占显存大头（$75\%\text{--}87.5\%$）的优化器状态与梯度压缩了 $N$ 倍！而 ZeRO-3 仅仅多出前向阶段的一次参数 All-Gather（总通信 $1.5\times$），且只要配合**异步预取**（Prefetching）——在算第 $l$ 层 GEMM 时提前在通信流预取第 $l+1$ 层参数——即可在计算受限区间内几乎零开销地实现模型状态 $N\times$ 线性缩减。
</div>

#### 实战显存账本：GPT-3 175B（$K = 12$ 口径，单卡 80 GB HBM）

| 集群规模（$\Psi = 175\text{B}$） | Baseline DDP | ZeRO-1 | ZeRO-2（FSDP `SHARD_GRAD_OP`） | ZeRO-3（FSDP `FULL_SHARD`） |
| :--- | :---: | :---: | :---: | :---: |
| **$N = 64$ 张 80 GB GPU** | $2,800\text{ GB}$（OOM） | $700 + 32.8 = 732.8\text{ GB}$（OOM） | $350 + 38.3 = 388.3\text{ GB}$（OOM） | **$43.75\text{ GB}$**（安全装入，余 $36\text{ GB}$ 给激活值） |
| **$N = 512$ 张 80 GB GPU** | $2,800\text{ GB}$（OOM） | $700 + 4.1 = 704.1\text{ GB}$（OOM） | $350 + 4.8 = 354.8\text{ GB}$（OOM） | **$5.47\text{ GB}$**（模型状态极轻，释放绝大部分 HBM） |

### 3.3 工业级代码路径剖析：PyTorch FSDP、异步预取与 HSDP 混合分片

在多机 8 卡 H100 集群上（机内 NVLink 900 GB/s，机间 InfiniBand 仅 50 GB/s/卡），如果在全部 $N$ 张跨机 GPU 上盲目开启 `FULL_SHARD`，每层前向与反向的 All-Gather 都会跨低速机间网络传输，极易跌入网络瓶颈。工程上的杀手锏是 **HSDP**（Hybrid Sharded Data Parallel，`ShardingStrategy.HYBRID_SHARD`）：**在高速机内 8 卡做 ZeRO-3 全切分（消除 8× 显存冗余且吃满 NVLink），在低速机间仅做传统 DDP 梯度同步（且可通过梯度累积大幅摊薄通信频次）**：

```python
import functools
from torch.distributed.fsdp import (
    FullyShardedDataParallel as FSDP,
    ShardingStrategy,
    BackwardPrefetch,
    MixedPrecision,
)
from torch.distributed.fsdp.wrap import transformer_auto_wrap_policy

# 按单个 TransformerBlock 粒度切分与按需 AllGather（过细则延迟爆炸，过粗则峰值显存过高）
auto_wrap_policy = functools.partial(
    transformer_auto_wrap_policy,
    transformer_layer_cls={TransformerBlock},
)

mp_policy = MixedPrecision(
    param_dtype=torch.bfloat16,   # 前向/反向计算精度
    reduce_dtype=torch.bfloat16,  # Reduce-Scatter 通信精度（或 FP32 提升数值稳定性）
    buffer_dtype=torch.bfloat16,
)

model = FSDP(
    model,
    auto_wrap_policy=auto_wrap_policy,
    mixed_precision=mp_policy,
    # FULL_SHARD = ZeRO-3；SHARD_GRAD_OP = ZeRO-2；HYBRID_SHARD = 机内 ZeRO-3 + 机间 DDP
    sharding_strategy=ShardingStrategy.HYBRID_SHARD,
    # 关键优化：前向/反向异步预取下一层参数，用计算流掩盖 All-Gather 耗时
    forward_prefetch=True,
    backward_prefetch=BackwardPrefetch.BACKWARD_PRE,
    limit_all_gathers=True,       # 防止 CPU 过度超前发射 All-Gather 导致瞬时显存峰值 OOM
)
```

---

## 四、同步屏障、异步陈旧性证明与大 Batch 缩放极限

解决完“单步通信带宽”与“显存容量”两堵墙后，数据并行面对第三重考验：**大规模集群中的节点异构、网络长尾抖动与统计收敛效率**（Slides 82–88）。

### 4.1 同步 vs 异步数据并行：五大系统维度的根本冲突

在**同步数据并行**（Synchronous Data Training；Slides 82–83）中，每步迭代末尾都设有一道全局同步屏障（AllReduce Barrier），全集群必须等待**最慢的那一张卡**完成计算才能更新参数，单步时间为 $T_{\text{sync}} = \max_{1 \le i \le N} T_i$。为了打破慢节点（Straggler）木桶效应，早期分布式系统尝试移除同步屏障，转向**异步数据并行**（Asynchronous Data Training；Slides 84–85）：每个 Worker 算完就立刻把梯度推给服务器更新权重、拉取最新权重进入下一步，绝不等待其他节点。

![图 21-4：异步数据并行训练（Asynchronous Data Training）五大核心特性（Slide 85）。课件用醒目红字标出其致命弱点——陈旧性（Staleness）：当某个 Worker 算完准备提交梯度时，它出发时读取的模型参数已被其他并发 Worker 多次改写而过期。](/assets/images/21_parallel_deep_learning_data_parallel_s85.png)

<div class="compare-grid">
  <div class="compare-card" markdown="1">
    <h4>同步数据并行（Synchronous DP）</h4>
    <ul>
      <li><strong>一致性（Consistency）</strong>：所有更新基于同一步完整全局批次，数学语义严格等价单卡大 Batch。</li>
      <li><strong>可复现性（Reproducibility）</strong>：更新顺序与拓扑确定，极易调试收敛曲线与超参数。</li>
      <li><strong>通信与木桶效应</strong>：每步全局同步带来空闲等待，最慢节点（Straggler）或单点故障会拖垮/挂死整个训练作业。</li>
    </ul>
  </div>
  <div class="compare-card" markdown="1">
    <h4>异步数据并行（Asynchronous DP）</h4>
    <ul>
      <li><strong>独立性与硬件效率</strong>：无全局屏障，异构集群或偶发抖动环境下硬件空转极低。</li>
      <li><strong>容错与硬件扩展</strong>：单个 Worker 宕机或掉速不会阻塞其余节点继续推进。</li>
      <li><strong>致命缺陷——陈旧性（Staleness）</strong>：提交的梯度基于过期参数 $w_{t-\tau}$ 计算，在非凸深度网络中引发严重收敛退化甚至发散。</li>
    </ul>
  </div>
</div>

### 4.2 有界陈旧性异步 SGD 的收敛方差严格证明与 Hogwild! 边界

异步训练的陈旧梯度究竟有多致命？我们通过严格的优化理论推导给出定量答案。

设目标函数 $F(w)$ 为 **$L$-光滑函数**（梯度满足 Lipschitz 连续：$\|\nabla F(x) - \nabla F(y)\|_2 \le L\|x - y\|_2$），随机梯度 $g(w; \xi)$ 无偏（$\mathbb{E}[g(w; \xi)] = \nabla F(w)$）且方差有界（$\mathbb{E}[\|g(w; \xi) - \nabla F(w)\|^2] \le \sigma^2$）。在异步 SGD 中，第 $t$ 次更新使用的梯度是在 $\tau_t$ 步前的陈旧权重 $w_{t-\tau_t}$ 上算出的，设最大陈旧度有界 $0 \le \tau_t \le \tau_{\max}$（在 $N$ 个同构 Worker 系统中，$\tau_{\max} = \Theta(N)$）：

$$w_{t+1} = w_t - \eta\, g_t, \qquad g_t = g(w_{t - \tau_t}; \xi_t)$$

**第一步：应用 $L$-光滑下降引理（Descent Lemma）**

$$F(w_{t+1}) \le F(w_t) - \eta \langle \nabla F(w_t), g_t \rangle + \frac{L\eta^2}{2}\|g_t\|^2$$

对当前随机样本 $\xi_t$ 取条件期望，利用方差分解 $\mathbb{E}_t[\|g_t\|^2] = \|\nabla F(w_{t-\tau_t})\|^2 + \mathbb{E}_t[\|g_t - \nabla F(w_{t-\tau_t})\|^2] \le \|\nabla F(w_{t-\tau_t})\|^2 + \sigma^2$：

$$\mathbb{E}_t[F(w_{t+1})] \le F(w_t) - \eta \langle \nabla F(w_t), \nabla F(w_{t-\tau_t}) \rangle + \frac{L\eta^2}{2}\|\nabla F(w_{t-\tau_t})\|^2 + \frac{L\eta^2}{2}\sigma^2$$

**第二步：恒等式拆解陈旧梯度内积项**

利用 $2\langle a, b \rangle = \|a\|^2 + \|b\|^2 - \|a - b\|^2$，并应用 $L$-光滑性 $\|\nabla F(w_t) - \nabla F(w_{t-\tau_t})\|^2 \le L^2 \|w_t - w_{t-\tau_t}\|^2$：

$$\mathbb{E}_t[F(w_{t+1})] \le F(w_t) - \frac{\eta}{2}\|\nabla F(w_t)\|^2 - \frac{\eta}{2}(1 - L\eta)\|\nabla F(w_{t-\tau_t})\|^2 + \frac{\eta L^2}{2}\|w_t - w_{t-\tau_t}\|^2 + \frac{L\eta^2}{2}\sigma^2$$

**第三步：Cauchy-Schwarz 不等式界定参数漂移 $\|w_t - w_{t-\tau_t}\|^2$**

因为 $w_t - w_{t-\tau_t} = -\eta \sum_{k=t-\tau_t}^{t-1} g_k$，由 Cauchy-Schwarz 不等式 $\left\|\sum_{k=1}^{\tau_t} v_k\right\|^2 \le \tau_t \sum_{k=1}^{\tau_t} \|v_k\|^2$ 取全期望得：

$$\mathbb{E}\big[\|w_t - w_{t-\tau_t}\|^2\big] \le \eta^2 \tau_{\max} \sum_{k=t-\tau_{\max}}^{t-1} \Big(\mathbb{E}\big[\|\nabla F(w_{k-\tau_k})\|^2\big] + \sigma^2\Big)$$

代入第二步并对 $t = 0, \dots, T-1$ 累加（每项 $\mathbb{E}[\|\nabla F(w_{k-\tau_k})\|^2]$ 至多被重复覆盖 $\tau_{\max}$ 次），即得核心收敛不等式：

$$\frac{\eta}{2}\sum_{t=0}^{T-1}\mathbb{E}\big[\|\nabla F(w_t)\|^2\big] \le F(w_0) - F^* - \frac{\eta}{2}\underbrace{\Big(1 - L\eta - \eta^2 L^2 \tau_{\max}^2\Big)}_{\text{稳定性项：必须} \ge 0}\sum_{t=0}^{T-1}\mathbb{E}\big[\|\nabla F(w_{t-\tau_t})\|^2\big] + T\left(\frac{L\eta^2}{2}\sigma^2 + \underbrace{\frac{\eta^3 L^2 \tau_{\max}^2}{2}\sigma^2}_{\text{陈旧性注入的额外方差}}\right)$$

<div class="formula-card" markdown="1">
<div class="box-label">证明揭示的两大灾难性推论 &amp; Hogwild! 失效根源</div>

1. **有效步长被迫按 $1/\tau_{\max}$ 坍塌**：为了使括号内稳定性项 $1 - L\eta - \eta^2 L^2 \tau_{\max}^2 \ge 0$ 不致发散，学习率上限被迫压缩至 $\eta \le O\!\left(\frac{1}{L\tau_{\max}}\right) = O\!\left(\frac{1}{LN}\right)$！Worker 扩充 $N$ 倍换来的吞吐加速，被被迫缩小 $N$ 倍的有效学习率几乎抵消殆尽。
2. **二阶陈旧噪声项放大**：额外方差项 $\frac{1}{2}\eta^3 L^2 \tau_{\max}^2 \sigma^2$ 随陈旧度平方增长，在高度非凸的深层网络损失曲面上直接体现为验证集精度永久掉点或梯度爆炸。
3. **为什么 Hogwild! 无法拯救现代 Transformer？**：**Hogwild!**（Recht et al., 2011）在多核共享内存上完全无锁异步更新权重并证明了近线性加速，但其成立依赖于极其苛刻的**梯度极度稀疏假设**（如协同过滤、稀疏词袋模型，每次更新只改写极少数坐标，线程写冲突概率 $\Delta \ll 1$）。而现代 **Dense Transformer** 的每个样本都会对绝大多数权重矩阵产生全稠密梯度，坐标冲突率趋近 100%，无锁异步假设彻底失效。
</div>

### 4.3 TensorFlow Backup Workers：用顺序统计量削平同步长尾

既然同步训练怕慢节点、异步训练怕陈旧梯度，有没有两全其美的系统设计？Google 在 TensorFlow 分布式系统中提出了极其优雅的 **Synchronous Training with Backup Workers**（Chen et al., 2016；Slides 86–88）：

- **机制**：每步逻辑上需要 $m$ 份微批次梯度，但系统实际启动 **$n = m + b$** 个 Worker（多配 $b$ 个备份节点）。每轮迭代一旦**最先完成的 $m$ 个 Worker** 提交梯度，立即执行同步更新并进入下一轮，直接丢弃其余最慢的 $b$ 个慢节点正在计算的梯度！
- **为什么数学上严格合法？**（Slide 86 核心 ML 属性）：随机梯度下降（SGD）在每一步本来就是**独立同分布地随机采样**训练样本！只要各 Worker 拿到的微批次彼此独立同分布，取最先到达的任意 $m$ 份梯度，依然构成总体梯度的**严格无偏估计且陈旧度 $\tau = 0$**。

用**顺序统计量**（Order Statistics）定量刻画它的尾延迟削减威力：设每个 Worker 单步耗时为固定计算时间 $T_0$ 加上服从指数分布 $\text{Exp}(\lambda)$ 的随机网络/系统抖动延迟（均值 $1/\lambda$）。记第 $k$ 小的耗时为 $T_{(k:n)}$：

- **无备份时**（$n = m$）：单步必须等全部 $m$ 个节点，期望耗时涉及调和数 $H_m = \sum_{j=1}^m \frac{1}{j} \approx \ln m + \gamma_E$：
  $$\mathbb{E}\big[T_{(m:m)}\big] = T_0 + \frac{1}{\lambda} H_m \approx T_0 + \frac{\ln m}{\lambda}$$
- **加入 $b$ 个备份后**（$n = m + b$）：仅等前 $m$ 快的节点，期望耗时陡降为：
  $$\mathbb{E}\big[T_{(m:m+b)}\big] = T_0 + \frac{1}{\lambda}\big(H_{m+b} - H_b\big) \approx T_0 + \frac{1}{\lambda}\ln\!\left(1 + \frac{m}{b}\right)$$

**直观算一笔账**：当 $m = 100$ 时，仅多投入 $b = 5$（**仅 5% 额外硬件成本**）个备份节点，就能把重尾放大因子从 $\ln 100 \approx 4.61$ 压缩到 $\ln(21) \approx 3.04$；若集群中偶发 $1\text{--}2$ 台遭遇硬件降频或交换机丢包卡顿 $10\times$ 的极端慢节点，Backup Workers 更是直接将其彻底踢出关键路径，且顺带获得了天然的**单点故障容错能力**（Slide 88）。

### 4.4 大 Batch 训练的统计收敛墙：Linear Scaling、LARS/LAMB 与临界批大小

即便通信延迟归零、显存无限大、也没有任何慢节点，**纯数据并行依然存在无法逾越的统计学天花板**。

当 GPU 数量从 $1$ 扩充到 $k$ 时，为了保住每张 GPU 上矩阵乘的高算术强度（Arithmetic Intensity，详见 [Lecture 08](../08_progperf2/) 与 [Lecture 09](../09_p_analysis/)），单卡微批次 $b$ 不能缩得太小，因此全局批大小必然放大为 $B = kb$。虽然随机梯度方差随之缩小为 $\text{Var}(\bar{g}_B) = \sigma^2 / (kb)$，但总更新步数在相同数据遍历量（Epoch）下减少了 $k$ 倍。

对比从同一权重 $w_t$ 出发的两种轨迹：
- **方式 A（$k$ 次小 Batch 串行更新，批大小 $b$，学习率 $\eta$）**：$w_{t+k} = w_t - \eta \sum_{j=0}^{k-1} \frac{1}{b}\sum_{x \in \mathcal{B}_j} \nabla l(x; w_{t+j})$；
- **方式 B（1 次大 Batch 同步更新，批大小 $kb$，学习率 $\hat{\eta}$）**：$\hat{w}_{t+1} = w_t - \hat{\eta}\frac{1}{kb}\sum_{j=0}^{k-1}\sum_{x \in \mathcal{B}_j} \nabla l(x; w_t)$。

在局部曲率平坦假设 $\nabla l(x; w_{t+j}) \approx \nabla l(x; w_t)$ 下，令 $w_{t+k} \approx \hat{w}_{t+1}$ 即得著名的 **线性学习率缩放法则**（Linear Scaling Rule，Goyal et al., 2017）：

$$\frac{\hat{\eta}}{kb} = \frac{\eta}{b} \implies \hat{\eta} = k\eta$$

上述推导同时也精确指出了大 Batch 缩放的三大失效边界与工程对策：

1. **训练初期曲率剧变 $\implies$ 渐进预热（Gradual Warmup）**：随机初始化附近损失曲面高度陡峭，平坦假设严重失效，直接用 $k\eta$ 会瞬间冲出稳定域；必须在前若干步将学习率从极小值线性爬坡至 $k\eta$。
2. **跨层梯度尺度失衡 $\implies$ LARS / LAMB 逐层信任比**：不同网络层权重范数 $\|w_l\|_2$ 与梯度范数 $\|\nabla L(w_l)\|_2$ 比值悬殊，大步长下某些层会率先炸裂。LARS（SGD）与 LAMB（Adam）通过逐层自适应信任比 $\lambda_l = \frac{\|w_l\|_2}{\|\nabla L(w_l)\|_2 + \beta \|w_l\|_2}$ 锁定每层相对更新比例 $\|\Delta w_l\| / \|w_l\|$，将 ResNet / BERT 可稳定训练的 Batch Size 推升至 32K–64K。
3. **临界批大小（Critical Batch Size）天花板**：McCandlish et al. (2018) 指出，对于任意模型与训练阶段，存在由梯度噪声尺度决定的信息论临界批大小：
   $$B_{\text{crit}} = \frac{\text{tr}(\Sigma)}{\|\nabla F(w)\|^2}$$
   其中 $\Sigma$ 为单样本梯度协方差矩阵。当 $B \ll B_{\text{crit}}$ 时，梯度的随机噪声主导误差，增大批大小带来近线性加速；一旦 **$B \gg B_{\text{crit}}$**，梯度方向已几乎逼近真实全样本梯度，继续增大批大小几乎不再减少收敛所需的总步数，导致严重算力浪费甚至泛化退化（落入尖锐极小值 Sharp Minima）。

**这就是为什么万卡大模型集群绝不可能只靠数据并行！** 当模型太大塞不下单卡（显存墙）或卡数太多导致 $B = N \cdot b \gg B_{\text{crit}}$（统计墙）时，必须将单个样本的前向与反向计算本身切分到多张卡上协同完成——请顺势衔接下一讲 [Lecture 23：张量模型并行与流水线并行](../23_dl_model_pipeline/)。

---

## 五、工程高频误区与系统诊断清单（Pitfalls）

<div class="callout" markdown="1">

**一线分布式训练最容易踩中的六大系统陷阱**

1. **陷阱 1 · 混淆“总通信字节”与“关键路径耗时”**：看到 Parameter Server、Ring 与朴素 Tree 的全网总流量都是 $2NM$，误以为三者速度相近。实际上 PS 在单卡串行化为 $O(NM/B)$，朴素 Tree 串行深度为 $O(M\log N / B)$，唯有 Ring（或双二叉树流水）能把全网链路同时吃满，将带宽瓶颈压至常数 $O(M/B)$。
2. **陷阱 2 · 忽略启动延迟 $\alpha$ 导致小张量/超大规模下 Ring 崩溃**：对上千个小张量逐个发起 AllReduce，或在千卡集群上对几百 KB 消息盲用 Ring，会导致 $2(N-1)\alpha$ 占掉 99% 以上时间。必须同时依靠 **Gradient Bucketing**（合并小张量越过 $M^*$）与 **NCCL Tree / 分层集合通信** 压低跳数。
3. **陷阱 3 · 梯度累积忘记套用 `model.no_sync()`**：在 PyTorch DDP 中做 $K_{\text{acc}}$ 步梯度累积以模拟大 Batch 时，如果不在前 $K_{\text{acc}}-1$ 步启用 `no_sync()`，每个微步都会白白触发一整套跨卡 AllReduce，把总通信量无端放大 $K_{\text{acc}}$ 倍！
4. **陷阱 4 · 跨机低带宽网络上盲用 ZeRO-3 / FSDP 陷入 Network-Bound**：ZeRO-3 虽然能把 70B/175B 模型塞进显存，但每步每层前向、反向都要全网 All-Gather 权重。如果跨机带宽仅 25–50 GB/s 而单卡微批次过小，通信时间会远超计算时间，GPU 算力利用率跌破 15%。工程破局必须组合 **HSDP**（机内 NVLink 做 ZeRO-3 + 机间做 DDP）、增大 micro-batch 与梯度累积，或引入 3D 并行。
5. **陷阱 5 · 显存规划漏算激活值与 $16\Psi / 20\Psi$ 口径偏差**：按 $16\Psi$ 算出模型状态占 72 GB 就以为能稳跑 80 GB H100，结果忽略了持久 FP32 梯度缓冲、长序列 Self-Attention 激活值、FSDP 预取未释放的临时全层参数（`limit_all_gathers=False` 时尤为致命）与缓存碎片，前向第一步即刻 OOM。
6. **陷阱 6 · Backup Workers 在变长序列任务中引入样本选择偏差**：Backup Workers 保持无偏的前提是“每个 Worker 耗时与样本内容独立”。但在 LLM / 语音变长序列训练中，如果某批样本恰好包含极长序列导致对应 Worker 恒定最慢，反复丢弃最慢 $b$ 个 Worker 会造成模型永远学不到长序列样本的系统性偏差！工程上必须先做长度分桶或按总 Token 数均衡打包（Sequence Packing）。
</div>

---

## 六、互动实验与综合自测演练

### 6.1 互动拓扑实验：从 Ring 跳数瓶颈到高维互连对分带宽

Ring AllReduce 的带宽最优性源于所有相邻链路并行满载，而它的致命短板——延迟项 $2(N-1)\alpha$ 随节点数线性爆炸——本质上正是**一维环拓扑的直径为 $\Theta(N)$** 所致（与 [Lecture 15 片上与集群互连网络](../15_interconnects/) 一脉相承）。调节下方交互计算器的节点规模 $N = k^2$ 与单链路带宽 $B$，直观对比一维 Ring、2D Mesh 与 2D Torus 在**网络直径**与**对分带宽**上的悬殊差距：

<div data-widget="cmu418-interconnect"></div>

**实验观察引导**：
1. 将网格边长从 $k = 4$（$N = 16$）拉升至 $k = 16$（$N = 256$），观察 Ring 的跳数直径如何飙升至 128 跳，而 2D Torus 仅 16 跳（$8\times$ 优势），且每节点均分对分带宽始终远高于 Ring。
2. 思考为什么超大规模集群（如 TPU Pod 的 2D/3D Torus 与 NVIDIA NVLink + Fat-Tree 集群）不再使用单一全局逻辑环，而是采用 **2D/3D 分维 Ring AllReduce** 或 **Double-Binary Tree**？提示：在 $k \times k$ 2D Torus 上先按行再按列执行两阶段 Ring AllReduce，延迟步数从 $2(N-1)$ 骤降至 $4(\sqrt{N}-1)$，同时保持最优带宽项！

### 6.2 综合工程计算与架构诊断自测题

<details class="problem-details">
<summary>自测题 1：α-β 模型定量对比 Parameter Server、Ring 与 Tree AllReduce 的性能交叉点</summary>
<div class="details-body" markdown="1">

**题目**：某 8 节点集群共有 $N = 64$ 张 GPU，每卡有效单向网络带宽 $B = 25\text{ GB/s}$，单跳固定消息启动延迟 $\alpha = 10\,\mu\text{s}$。现对一个 FP16 梯度张量执行同步归约：
1. 当梯度张量大小 $M = 2\text{ GB}$（对应 1B 参数模型）时，分别计算共置 Parameter Server、Ring AllReduce 与朴素（未流水化）Tree AllReduce 的理论通信耗时；
2. 推导并计算 Ring AllReduce 相比朴素 Tree AllReduce 更快的最小临界消息大小 $M^*$；
3. 当消息缩小至 $M = 1\text{ MB}$ 且集群扩张至 $N = 1024$ 张 GPU 时，Ring 与朴素 Tree 谁更快？量化差距并解释这对 PyTorch DDP 与 NCCL 设计的直接启示。

---

**分步推导**：

1. **$N = 64, M = 2\text{ GB}, B = 25\text{ GB/s}, \alpha = 10^{-5}\text{ s} = 0.01\text{ ms}$**：
   - 单份完整梯度纯传输时间：$\frac{M}{B} = \frac{2\text{ GB}}{25\text{ GB/s}} = 0.08\text{ s} = 80\text{ ms}$。
   - **共置 Parameter Server**：
     $$T_{\text{PS}} = 2\alpha + 2(N - 1)\frac{M}{B} = 0.02\text{ ms} + 2 \times 63 \times 80\text{ ms} = 10080.02\text{ ms} \approx \mathbf{10.08\text{ s}}$$
   - **Ring AllReduce**：
     $$T_{\text{Ring}} = 2(N - 1)\alpha + 2\frac{N - 1}{N}\frac{M}{B} = 2(63)(0.01\text{ ms}) + 2\left(\frac{63}{64}\right)(80\text{ ms}) = 1.26 + 157.50 = \mathbf{158.76\text{ ms}}$$
   - **朴素 Tree AllReduce**（$\log_2 64 = 6$）：
     $$T_{\text{Tree}} = 2(\log_2 N)\alpha + 2(\log_2 N)\frac{M}{B} = 12(0.01\text{ ms}) + 12(80\text{ ms}) = 0.12 + 960 = \mathbf{960.12\text{ ms}}$$
   - **结论**：大消息场景下，Ring 比朴素 Tree 快 **$6.05\times$**，比 Parameter Server 快 **$63.5\times$**！

2. **求 $T_{\text{Ring}} < T_{\text{Tree}}$ 的临界消息大小 $M^*$**：
   $$2(N - 1)\alpha + 2\frac{N - 1}{N}\frac{M}{B} < 2(\log_2 N)\alpha + 2(\log_2 N)\frac{M}{B}$$
   移项整理：
   $$M^* = \frac{N - 1 - \log_2 N}{\log_2 N - \frac{N-1}{N}} \cdot \alpha B$$
   带宽时延积 $\alpha B = 10^{-5}\text{ s} \times 25 \times 10^9\text{ B/s} = 250\text{ KB}$，代入 $N = 64$：
   $$M^* = \frac{63 - 6}{6 - 0.984375} \times 250\text{ KB} = \frac{57}{5.015625} \times 250\text{ KB} \approx \mathbf{2.84\text{ MB}}$$
   只要单次通信消息小于 $2.84\text{ MB}$，Ring 的跳数延迟惩罚就会反超其带宽优势。

3. **千卡小消息场景（$M = 1\text{ MB}, N = 1024, \log_2 N = 10$）**：
   - 单份传输时间：$\frac{M}{B} = \frac{1\text{ MB}}{25000\text{ MB/s}} = 0.04\text{ ms}$。
   - **Ring AllReduce**：$T_{\text{Ring}} = 2(1023)(0.01) + 2\left(\frac{1023}{1024}\right)(0.04) = 20.46 + 0.08 = \mathbf{20.54\text{ ms}}$（**99.6% 时间全浪费在延迟 $\alpha$ 上**）。
   - **朴素 Tree AllReduce**：$T_{\text{Tree}} = 20(0.01) + 20(0.04) = 0.20 + 0.80 = \mathbf{1.00\text{ ms}}$。
   - **系统启示**：此时 Tree 比 Ring 快 **$20.5\times$**！这直接解释了为何 PyTorch DDP 必须将小梯度合并为 25 MB 桶越过 $M^*$，以及为何 NCCL 在大规模集群上自动切换为 Double-Binary Tree。

</div>
</details>

<details class="problem-details">
<summary>自测题 2：反向梯度分桶（Gradient Bucketing）重叠条件与最优桶大小闭式求解</summary>
<div class="details-body" markdown="1">

**题目**：某神经网络总 FP16 梯度大小 $M = 500\text{ MB}$，均匀分布于各层，整个反向传播纯计算总耗时 $T_{\text{bwd}} = 40\text{ ms}$（近似按梯度字节均匀分布，即每算出 $S\text{ MB}$ 梯度耗时 $0.08S\text{ ms}$）。在 $N = 16$ 张 GPU 上使用 Ring AllReduce（单向带宽 $B = 50\text{ GB/s}$，单跳延迟 $\alpha = 15\,\mu\text{s}$）：
1. 若不做计算-通信重叠（反向结束后一次性 AllReduce），反向 + 通信总耗时是多少？
2. 若划分为每桶大小 $S_b$（MB）的均匀桶，写出单桶通信时间 $T_{\text{comm}}(S_b)$ 与单桶计算时间 $T_{\text{bwd}}(S_b)$，求出能完全隐藏前 $K_b - 1$ 个桶通信的最小桶阈值 $S_b^*$；
3. 分别计算 $S_b = 5\text{ MB}$、$S_b = 25\text{ MB}$、$S_b = 100\text{ MB}$ 与 $S_b = S_b^*$ 时的反向 + 通信总耗时，解释为何桶太小反而比不重叠更慢。

---

**分步推导**：

1. **无重叠基线**：
   - Ring 启动延迟项：$2(N - 1)\alpha = 2 \times 15 \times 0.015\text{ ms} = 0.45\text{ ms}$。
   - Ring 带宽项：$2\frac{15}{16}\frac{500\text{ MB}}{50000\text{ MB/s}} = 1.875 \times 10\text{ ms} = 18.75\text{ ms}$。
   - 一次性 AllReduce 耗时：$0.45 + 18.75 = 19.20\text{ ms}$，总耗时 $40 + 19.20 = \mathbf{59.20\text{ ms}}$。

2. **分桶重叠临界阈值 $S_b^*$**：
   - 单桶通信耗时（$S_b$ 单位 MB）：
     $$T_{\text{comm}}(S_b) = 0.45 + 1.875 \times \frac{S_b}{50} = 0.45 + 0.0375\,S_b\text{ (ms)}$$
   - 单桶反向计算耗时：$T_{\text{bwd}}(S_b) = 0.08\,S_b\text{ (ms)}$。
   - 令 $T_{\text{comm}}(S_b) \le T_{\text{bwd}}(S_b)$：
     $$0.45 + 0.0375\,S_b \le 0.08\,S_b \implies 0.0425\,S_b \ge 0.45 \implies S_b \ge S_b^* = \mathbf{10.59\text{ MB}}$$
   - **分段总耗时函数**：
     - 当 $S_b \ge 10.59\text{ MB}$ 时（计算主导，前 $K_b-1$ 桶全隐藏，仅暴露末桶通信）：
       $$T_{\text{total}}(S_b) = T_{\text{bwd}} + T_{\text{comm}}(S_b) = 40.45 + 0.0375\,S_b$$
     - 当 $S_b < 10.59\text{ MB}$ 时（通信队列主导，总时间为首桶计算 + 全部 $M/S_b$ 桶串行通信）：
       $$T_{\text{total}}(S_b) = T_{\text{bwd}}(S_b) + \frac{M}{S_b}T_{\text{comm}}(S_b) = 18.75 + 0.08\,S_b + \frac{225}{S_b}$$

3. **四组桶大小量化对比**：
   - **$S_b = 5\text{ MB} < 10.59\text{ MB}$**：100 个桶累积启动延迟高达 $45\text{ ms}$，通信流严重拥塞，$T_{\text{total}}(5) = 18.75 + 0.40 + 45 = \mathbf{64.15\text{ ms}}$（**比不重叠的 59.20 ms 还慢 8.4%！**）。
   - **$S_b = S_b^* = 10.59\text{ MB}$**（理论全局最优）：$T_{\text{total}}(10.59) = 40.45 + 0.40 = \mathbf{40.85\text{ ms}}$（隐藏了 **95.6%** 的通信开销！）。
   - **$S_b = 25\text{ MB}$**（PyTorch DDP 默认值）：$T_{\text{total}}(25) = 40.45 + 0.9375 = \mathbf{41.39\text{ ms}}$（仅暴露 1.39 ms，兼顾了层间算力波动余量）。
   - **$S_b = 100\text{ MB}$**：$T_{\text{total}}(100) = 40.45 + 3.75 = \mathbf{44.20\text{ ms}}$（尾暴露通信开始显著抬头）。

</div>
</details>

<details class="problem-details">
<summary>自测题 3：70B 大模型在 32×H100 集群上的 ZeRO-1/2/3 与 HSDP 容量及网络瓶颈规划</summary>
<div class="details-body" markdown="1">

**题目**：一套 4 节点 $\times$ 8 卡的 $N = 32$ 张 NVIDIA H100（80 GB HBM）集群，机内 NVLink 单卡有效单向聚合带宽 $B_{\text{intra}} = 400\text{ GB/s}$，跨机 InfiniBand 单卡有效单向带宽 $B_{\text{inter}} = 40\text{ GB/s}$。计划使用混合精度 Adam（经典 ZeRO 口径 $K = 12$，基线模型状态 $16\Psi$ 字节）训练一个 $\Psi = 70\text{B}$ 参数大模型。已知每卡前向激活值（开启重计算）+ 框架固定开销为 $24\text{ GB}$，单卡单微步前向 + 反向纯计算时间为 $T_{\text{comp}} = 1.2\text{ s}$。
1. 分别计算 Baseline DDP、ZeRO-1、ZeRO-2、全局 ZeRO-3（32 卡 `FULL_SHARD`）与 HSDP（机内 8 卡 `FULL_SHARD` + 机间 4 路 DDP）下的单卡总显存需求，判断哪些方案能装入 80 GB 显存；
2. 对全局 ZeRO-3 方案，计算每步理论纯通信耗时（忽略 $\alpha$），并分别求出无重叠与最大重叠下的 GPU 算力利用率上限，指出根本瓶颈及两种工程破局方案。

---

**分步推导**：

1. **单卡显存核算**（$\Psi = 70\text{B}$，按十进制 GB 计：FP16 参数 $140\text{ GB}$、FP16 梯度 $140\text{ GB}$、FP32 优化器状态 $840\text{ GB}$，模型状态总计 $1,120\text{ GB}$）：
   - **Baseline DDP**：$1120 + 24 = \mathbf{1144\text{ GB}}$ $\to$ 严重 OOM。
   - **ZeRO-1**：$140 + 140 + \frac{840}{32} + 24 = \mathbf{330.25\text{ GB}}$ $\to$ OOM。
   - **ZeRO-2**：$140 + \frac{140 + 840}{32} + 24 = \mathbf{194.63\text{ GB}}$ $\to$ OOM（单 FP16 权重就超 80 GB）。
   - **HSDP（8 卡切分）**：模型状态仅按机内 8 卡切分，单卡占 $\frac{1120}{8} = 140\text{ GB}$，加激活值 $164\text{ GB} > 80\text{ GB}$ $\to$ **70B 模型无法在 8 卡 HSDP 下装入**（但对 30B 以下模型，8 卡 HSDP 仅占 $\le 60\text{ GB}$，可完美规避跨机权重 All-Gather！）。
   - **全局 32 卡 ZeRO-3（`FULL_SHARD`）**：$\frac{1120}{32} + 24 = 35.0 + 24 = \mathbf{59.0\text{ GB}} \le 80\text{ GB}$ $\to$ **纯数据并行家族中唯一可装入方案**（余 21 GB 留给预取层参数与通信缓冲）。

2. **全局 ZeRO-3 通信瓶颈与算力利用率**：
   - 每步单卡跨机通信总量（前向 AG + 反向 AG + 反向 RS，每次 $\frac{31}{32} \cdot 2\Psi = 135.625\text{ GB}$）：
     $$V_{\text{comm}} = 3 \times 135.625\text{ GB} = \mathbf{406.875\text{ GB}}$$
   - 跨机纯通信耗时：
     $$T_{\text{comm}} = \frac{406.875\text{ GB}}{40\text{ GB/s}} \approx \mathbf{10.17\text{ s}}$$
   - **算力利用率诊断**：
     - 无重叠时：$T_{\text{step}} = 1.2 + 10.17 = 11.37\text{ s}$，利用率仅 $\frac{1.2}{11.37} \approx \mathbf{10.6\%}$；
     - 开启异步 Prefetch 最大重叠时：由于 $T_{\text{comm}} = 10.17\text{ s} \gg T_{\text{comp}} = 1.2\text{ s}$，计算完全无法掩盖通信（陷入彻底的 **Network-Bound**），总步长被锁死在 $\max(1.2, 10.17) = 10.17\text{ s}$，算力利用率上限仅 $\frac{1.2}{10.17} \approx \mathbf{11.8\%}$！
   - **工程破局方案**：
     1. **拉高计算-通信比**：利用剩余 21 GB 显存把单卡 micro-batch 放大（配合梯度检查点），把 $T_{\text{comp}}$ 推升至接近或超过 $T_{\text{comm}}$（注意：在 ZeRO-3 中增大单卡 micro-batch 可线性增加 $T_{\text{comp}}$，而参数 All-Gather 通信量 $V_{\text{comm}}$ 保持不变！）；
     2. **升级为 3D 并行**（进入 [Lecture 23](../23_dl_model_pipeline/)）：在高速机内 8 卡做张量并行（TP=8，吃满 400 GB/s NVLink），机间 4 节点做流水线并行（PP=4，仅传激活张量而非 140 GB 权重）或 DP+ZeRO-1，彻底消除 70B 权重跨 InfiniBand 高频 All-Gather！

</div>
</details>

<details class="problem-details">
<summary>自测题 4：异步 SGD 陈旧步长限制、Backup Workers 顺序统计量加速与分布偏差诊断</summary>
<div class="details-body" markdown="1">

**题目**：某分布式训练任务需要每步聚合 $m = 64$ 份有效微批次梯度。已知单个 Worker 单步计算基础耗时 $T_0 = 80\text{ ms}$，受共享机房网络拥塞与 GC 抖动影响，额外随机延迟独立同分布服从指数分布 $\text{Exp}(\lambda)$（平均额外延迟 $1/\lambda = 20\text{ ms}$）。
1. 若直接采用朴素 64 卡同步训练，估算单步期望耗时 $\mathbb{E}[T_{(64:64)}]$（提示：调和数 $H_n \approx \ln n + 0.577$）；
2. 若多配 $b = 4$ 个 Backup Workers（共 $n = 68$ 卡，每步取最快 64 卡），计算新的单步期望耗时、单步加速比与**单位硬件算力有效吞吐变化**（考虑多花的 $4/64 = 6.25\%$ 算力成本）；
3. 若改为完全异步 SGD（无屏障，$N = 64$，最大陈旧度 $\tau_{\max} \approx 64$），结合本讲证明的稳定性条件 $1 - L\eta - \eta^2 L^2 \tau_{\max}^2 \ge 0$，估算允许的最大安全学习率 $\eta_{\text{async}}$ 相对同步学习率 $\eta_{\text{sync}} = \frac{1}{L}$ 萎缩了多少倍？
4. 若将 Backup Workers 直接应用于长度分布跨度极大（128 tokens 至 16,384 tokens）的 LLM 预训练，且不同 Worker 随机抓取单条文档直接计算，会产生什么致命训练隐患？如何修复？

---

**分步推导**：

1. **无备份 64 卡同步训练**：
   $$H_{64} \approx \ln 64 + 0.577 = 4.159 + 0.577 = 4.736$$
   $$\mathbb{E}\big[T_{(64:64)}\big] = 80 + 20 \times 4.736 = 80 + 94.72 = \mathbf{174.72\text{ ms}}$$
   （可见虽然平均单卡仅需 $80 + 20 = 100\text{ ms}$，但 64 卡木桶效应让同步步长暴涨至 174.72 ms，近 43% 时间耗在等长尾慢卡！）

2. **加入 $b = 4$ 个 Backup Workers（$n = 68$）**：
   - 精确调和数差：$H_{68} - H_4 \approx (\ln 68 + 0.577) - \left(1 + \frac{1}{2} + \frac{1}{3} + \frac{1}{4}\right) = (4.220 + 0.577) - 2.083 = 2.714$。
   - 新单步期望耗时：
     $$\mathbb{E}\big[T_{(64:68)}\big] = 80 + 20 \times 2.714 = 80 + 54.28 = \mathbf{134.28\text{ ms}}$$
   - **单步端到端加速比**：$\frac{174.72}{134.28} \approx \mathbf{1.301\times}$（时间骤减 23.1%！）。
   - **单位卡有效吞吐（性价比）变化**：投入算力增加 $\frac{68}{64} = 1.0625\times$，而产出速度提升 $1.301\times$，因此每张 GPU 的平均有效样本吞吐反而净提升 $\frac{1.301}{1.0625} - 1 \approx \mathbf{+22.5\%}$！这就是以极小冗余换取超高集群效率的经典系统杠杆。

3. **异步 SGD 安全学习率萎缩倍率**：
   令 $x = L\eta > 0$，稳定性条件 $1 - x - \tau_{\max}^2 x^2 \ge 0$ 代入 $\tau_{\max} = 64$：
   $$4096 x^2 + x - 1 \le 0 \implies x_{\max} = \frac{-1 + \sqrt{1 + 16384}}{8192} \approx \frac{127}{8192} \approx \frac{1}{64.5}$$
   即最大安全学习率 $\eta_{\text{async}} \le \frac{1}{64.5 L}$，相比同步基准 $\eta_{\text{sync}} = \frac{1}{L}$ **萎缩了约 $64.5\times$**——几乎把 64 卡并发吞吐收益全部吃光！

4. **变长 LLM 序列的选择偏差（Selection Bias）与修复**：
   - **隐患**：Self-Attention 计算量随序列长度呈 $O(L^2)$ 增长，拿到 16K 长文档的 Worker 必然恒定落入最慢的 4 个节点而被 Backup Workers 机制**系统性丢弃**！导致长上下文文档几乎从未参与梯度更新，训练分布严重畸变，模型长文本能力彻底崩塌。
   - **修复方案**：采用 **Sequence Packing（定长拼接打包）** 将多条短文档首尾拼接并辅以块对角 Attention Mask，或使用 **Token-Budget 均衡采样**，使每个 Worker 在每步处理的计算量（FLOPs）高度一致，重新满足“慢节点随机性与样本特征独立”的数学前提。

</div>
</details>

---

**知识脉络衔接**：本讲系统构建了分布式数据并行的三大工程支柱——去中心化带宽最优通信（Ring / Double-Tree AllReduce + 梯度分桶重叠）、零冗余显存切分（ZeRO-1/2/3 与 PyTorch FSDP / HSDP）以及同步长尾与大 Batch 缩放法则。当单个神经网络层大到单卡连激活都放不下，或集群规模突破临界批大小 $B_{\text{crit}}$ 时，纯数据并行走到尽头——请立即进入下一讲 [Lecture 23：并行深度学习 II——张量模型并行与流水线并行系统](../23_dl_model_pipeline/)，掌握 Megatron-LM 层内张量切分、GPipe / 1F1B 流水线气泡推导与 3D 混合并行架构。
