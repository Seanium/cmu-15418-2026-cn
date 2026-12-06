本精学版围绕 **CMU 15-418 Lecture 21（并行深度学习 I：数据并行与梯度通信）** 展开硬核系统推导与架构剖析。在前序课程（L01–L20）中，我们从单核流水线、GPU SIMT 执行、缓存一致性协议一路深入到片上与集群互连网络；而从本讲开始，我们将所有底层硬件特性（互连带宽、通信延迟、显存容量墙、同步屏障与尾延迟）汇聚到一个现代最具代表性的超大规模并行负载——**分布式深度学习训练**之中。

<div class="callout" markdown="1">
**本讲核心学习地图（解决哪三大系统瓶颈？）**

1. **通信带宽墙（Communication Bottleneck）**：为什么中心化 Parameter Server 在大集群下必然坍塌？如何用 $\alpha$-$\beta$ 通信模型严格证明 Ring AllReduce 的带宽最优性，并利用反向梯度分桶（Gradient Bucketing）隐藏通信开销？
2. **显存容量墙（Memory Capacity Wall）**：为什么一个 175B 参数的模型需要 2800 GB 显存？ZeRO Stage 1/2/3（及 PyTorch DDP / FSDP）如何通过状态切分在不改变数学语义的前提下彻底消除跨卡显存冗余？
3. **同步尾延迟与收敛统计墙（Straggler & Convergence Wall）**：异步 SGD 的陈旧梯度（Stale Gradients）究竟如何从数学上破坏收敛方差？Backup Workers 与大 Batch 缩放法则（Linear Scaling + Warmup / LARS）如何在吞吐与泛化精度之间寻找系统最优点？
</div>

---

## 1. 数据并行执行模型与通信成本的 $\alpha$-$\beta$ 严格推导

数据并行的本质是利用 Mini-batch SGD 的线性可加性：将全局批次 $B$ 均分至 $N$ 张 GPU（每卡微批次大小为 $b = B/N$），每张卡独立完成前向与反向计算后，必须将 $N$ 份维度相同的梯度张量（设总字节数为 $M$，或参数量为 $\Psi$ 对应字节数 $M = s\Psi$）执行全局求平均，使所有 GPU 同步进入下一轮迭代。

![图 21-1：数据并行（Data Parallelism）三阶段架构图（Slide 9）。数据切分到 N 张 GPU 独立计算局部梯度，随后通过 Gradients Aggregation 模块完成跨卡归约。](/assets/images/21_parallel_deep_learning_data_parallel_s09.png)

要精确量化不同梯度聚合算法的端到端时间，必须引入并行通信分析的标准 **$\alpha$-$\beta$ 模型（Hockney Model）**：单次点对点发送长度为 $S$ 字节的消息耗时为：

$$T_{\text{p2p}}(S) = \alpha + \frac{S}{B}$$

其中，$\alpha$ 为**消息启动固定延迟（Latency）**（包含软件栈开销、PCIe/NVLink/InfiniBand 握手与传输传播时间），$B$ 为单节点**有效单向网络注入带宽（Bandwidth，单位 Byte/s）**，$\beta = 1/B$ 为每字节传输时间。假设网络支持全双工（Full-Duplex，即节点可同时以带宽 $B$ 发送和接收）。

### 1.1 Parameter Server 的中心化瓶颈推导

考虑两种常见的单逻辑参数服务器（PS）部署拓扑，梯度与权重大小均为 $M$ 字节：

1. **PS 共置于某一工作节点上（$N$ 节点系统中，1 节点兼任 PS，其余 $N-1$ 节点为纯 Worker）**：
   - **Push 阶段**：$N-1$ 个外部 Worker 同时向 PS 发送各自的 $M$ 字节梯度。PS 的单一入站网卡必须串行消化全部 $(N-1)M$ 字节，耗时：
     $$T_{\text{push}} = \alpha + \frac{(N-1)M}{B}$$
   - **Pull 阶段**：PS 聚合更新后，向 $N-1$ 个外部 Worker 分别回传 $M$ 字节的新权重。PS 的单一出站网卡必须发送 $(N-1)M$ 字节，耗时：
     $$T_{\text{pull}} = \alpha + \frac{(N-1)M}{B}$$
   - **PS 侧端到端通信耗时**：
     $$T_{\text{PS}} = 2\alpha + 2(N-1)\frac{M}{B}$$
2. **PS 为独立专用服务器（独立于 $N$ 个 Worker 之外）**：PS 需接收全部 $N$ 份梯度并下发 $N$ 份新参数，则瓶颈耗时为：
   $$T_{\text{PS, dedicated}} = 2\alpha + 2N\frac{M}{B}$$

**核心结论**：无论是否共置，Parameter Server 的带宽项均与集群规模 $N$ 呈**线性正比 $O(NM/B)$**。即使将参数切分到 $P$ 台参数服务器上，每台 PS 仍需承受 $O(\frac{N}{P}\frac{M}{B})$ 的流量，只有当 PS 数量随 Worker 数量同步扩张（$P = N$，即退化为全对等架构）时才能消除单点瓶颈——这正是去中心化集合通信 **AllReduce** 的出发点。

### 1.2 带宽最优算法：Ring AllReduce 精确推导与时序图解

将 $N$ 块 GPU 逻辑连接为一个有向环：$P_0 \to P_1 \to \cdots \to P_{N-1} \to P_0$。将每块 GPU 上长度为 $M$ 字节的梯度向量均匀划分为 $N$ 个连续切片（Chunk / Slice），每个切片大小为 $M/N$ 字节。Ring AllReduce 由两个对称阶段构成：

1. **Phase 1：Reduce-Scatter（归约-散射，共 $N-1$ 步）**
   - 在每一步 $t \in \{0, 1, \dots, N-2\}$ 中，每个节点 $P_i$ 将当前负责发送的 1 个切片（$M/N$ 字节）发给下游 $P_{(i+1)\bmod N}$，同时从上游 $P_{(i-1)\bmod N}$ 接收 1 个切片并在本地做逐元素加法。
   - 每步耗时为 $\alpha + \frac{M}{NB}$（忽略极小的本地加法算力开销，或计入流水线）。
   - $N-1$ 步结束后，**每块 GPU 恰好持有 1 个互不相同的切片的全局完全求和结果**。
   - Phase 1 总耗时：
     $$T_{\text{RS}} = (N - 1)\left(\alpha + \frac{M}{NB}\right) = (N - 1)\alpha + \frac{N - 1}{N}\frac{M}{B}$$

2. **Phase 2：All-Gather（全收集，共 $N-1$ 步）**
   - 每个节点将其在 Phase 1 获得的“已完成全局求和的切片”沿环向下游发送；收到切片的节点直接覆盖本地旧分片，并在下一步继续向下游转发。
   - 经过 $N-1$ 步后，所有节点集齐全部 $N$ 个全局求和切片。
   - Phase 2 总耗时：
     $$T_{\text{AG}} = (N - 1)\left(\alpha + \frac{M}{NB}\right) = (N - 1)\alpha + \frac{N - 1}{N}\frac{M}{B}$$

合并两阶段，得到 **Ring AllReduce 的精确通信时间模型**：

$$T_{\text{Ring}} = T_{\text{RS}} + T_{\text{AG}} = 2(N - 1)\alpha + 2\frac{N - 1}{N}\frac{M}{B}$$

<div class="callout" markdown="1">
**为什么 Ring AllReduce 被称为“带宽最优（Bandwidth-Optimal）”？**

从信息论下界推导：在 $N$ 个节点执行 AllReduce 时，任意节点上的本地梯度（$M$ 字节）最终都必须影响其余 $N-1$ 个节点，且每个节点本地原本只拥有 $M$ 字节中自己那一份贡献。要让全部 $N$ 个节点完成归约，全网至少需要发生 $(N-1)M$ 字节的跨节点发送用于归约、以及 $(N-1)M$ 字节的跨节点发送用于广播（更严格地说，对每块节点至少要发出 $\frac{N-1}{N}M$ 字节用于 Reduce-Scatter，再接收 $\frac{N-1}{N}M$ 字节的最终结果）。单节点总发送下界严格为 $2\frac{N-1}{N}M$。

Ring AllReduce 的带宽项 $2\frac{N-1}{N}\frac{M}{B}$ **精确命中理论下界**！而且当 $N \to \infty$ 时，单卡带宽耗时收敛于常数 **$2M/B$，与 GPU 数量 $N$ 完全无关**！
</div>

#### ASCII 硬件时序图：4-GPU Ring AllReduce 全流程追踪

设 $N = 4$ 块 GPU（`G0, G1, G2, G3`），梯度向量切分为 4 个切片 `[0], [1], [2], [3]`。记 $g_k^{(i)}$ 表示 `Gi` 上第 $k$ 个切片的初始局部梯度，$S_k = \sum_{i=0}^{3} g_k^{(i)}$ 表示第 $k$ 个切片的**全局求和结果**。

```text
逻辑环拓扑：  G0 ──▶ G1 ──▶ G2 ──▶ G3 ──▶ G0   (每步每条链路并行传输 1 个切片 = M/4 字节)

==================== Phase 1: Reduce-Scatter (N-1 = 3 步) ====================
初始状态 (t=0):
  G0: [ g0^(0),  g1^(0),  g2^(0),  g3^(0) ]
  G1: [ g0^(1),  g1^(1),  g2^(1),  g3^(1) ]
  G2: [ g0^(2),  g1^(2),  g2^(2),  g3^(2) ]
  G3: [ g0^(3),  g1^(3),  g2^(3),  g3^(3) ]

Step 1 发送: G0→G1 发[0], G1→G2 发[1], G2→G3 发[2], G3→G0 发[3] (收到后累加)
  G0: [ g0^(0),      g1^(0),      g2^(0),      g3^(0+3) ]
  G1: [ g0^(0+1),    g1^(1),      g2^(1),      g3^(1)   ]
  G2: [ g0^(2),      g1^(1+2),    g2^(2),      g3^(2)   ]
  G3: [ g0^(3),      g1^(3),      g2^(2+3),    g3^(3)   ]

Step 2 发送: G0→G1 发[3], G1→G2 发[0], G2→G3 发[1], G3→G0 发[2] (收到后累加)
  G0: [ g0^(0),      g1^(0),      g2^(0+2+3),  g3^(0+3) ]
  G1: [ g0^(0+1),    g1^(1),      g2^(1),      g3^(0+1+3)]
  G2: [ g0^(0+1+2),  g1^(1+2),    g2^(2),      g3^(2)   ]
  G3: [ g0^(3),      g1^(1+2+3),  g2^(2+3),    g3^(3)   ]

Step 3 发送: G0→G1 发[2], G1→G2 发[3], G2→G3 发[0], G3→G0 发[1] (收到后累加)
  G0: [ g0^(0),      *S1*,        g2^(0+2+3),  g3^(0+3) ]  ◀ G0 集齐切片[1]的全局和 S1
  G1: [ g0^(0+1),    g1^(1),      *S2*,        g3^(0+1+3)]  ◀ G1 集齐切片[2]的全局和 S2
  G2: [ g0^(0+1+2),  g1^(1+2),    g2^(2),      *S3*     ]  ◀ G2 集齐切片[3]的全局和 S3
  G3: [ *S0*,        g1^(1+2+3),  g2^(2+3),    g3^(3)   ]  ◀ G3 集齐切片[0]的全局和 S0

==================== Phase 2: All-Gather (N-1 = 3 步) =======================
Step 4 发送: G0→G1 发S1, G1→G2 发S2, G2→G3 发S3, G3→G0 发S0 (收到后直接覆盖)
  G0: [ *S0*,  *S1*,  ...,   ...  ]
  G1: [ ...,   *S1*,  *S2*,  ...  ]
  G2: [ ...,   ...,   *S2*,  *S3* ]
  G3: [ *S0*,  ...,   ...,   *S3* ]

Step 5 发送: G0→G1 发S0, G1→G2 发S1, G2→G3 发S2, G3→G0 发S3
  G0: [ *S0*,  *S1*,  ...,   *S3* ]
  G1: [ *S0*,  *S1*,  *S2*,  ...  ]
  G2: [ ...,   *S1*,  *S2*,  *S3* ]
  G3: [ *S0*,  ...,   *S2*,  *S3* ]

Step 6 发送: G0→G1 发S3, G1→G2 发S0, G2→G3 发S1, G3→G0 发S2
  G0: [ *S0*,  *S1*,  *S2*,  *S3* ]  ✔ 全部切片同步完成
  G1: [ *S0*,  *S1*,  *S2*,  *S3* ]  ✔ 全部切片同步完成
  G2: [ *S0*,  *S1*,  *S2*,  *S3* ]  ✔ 全部切片同步完成
  G3: [ *S0*,  *S1*,  *S2*,  *S3* ]  ✔ 全部切片同步完成
```

### 1.3 Ring vs. Tree vs. Butterfly / Rabenseifner 的 $\alpha$-$\beta$ 权衡

虽然 Ring AllReduce 在大消息场景下达到带宽最优，但请注意它的**延迟项 $2(N-1)\alpha$ 随节点数 $N$ 线性增长**！当集群扩大到数千张 GPU（例如 $N = 1024$）或通信张量较小时，Ring 的 2046 跳延迟将彻底摧毁性能。下表给出完整 $\alpha$-$\beta$ 对比：

| 集合通信算法 | 通信步数（延迟项） | 关键路径带宽项 | 适用区间与工程实现要点 |
| :--- | :---: | :---: | :--- |
| **Parameter Server（共置）** | $2\alpha$ | $2(N-1)\frac{M}{B}$ | 仅适用于极小规模或极度稀疏梯度（Embedding 表） |
| **Naïve AllReduce** | $(N-1)\alpha$ 或 $\alpha$ | $(N-1)\frac{M}{B}$ | 仅适用于 $N \le 4$ 且有全互联 NVSwitch 的小消息 |
| **Ring AllReduce** | $2(N-1)\alpha$ | $2\frac{N-1}{N}\frac{M}{B}$ | **大消息、中小 $N$ 带宽最优**；大 $N$ 时 $2(N-1)\alpha$ 退化严重 |
| **朴素 Tree AllReduce（课件）** | $2(\log_2 N)\alpha$ | $2(\log_2 N)\frac{M}{B}$ | 延迟对数级最优，但不分块时每层发整向量，带宽浪费 |
| **双二叉树（NCCL Double-Binary Tree）** | $2(\log_2 N)\alpha$ | $\approx 2\frac{M}{B}$（流水化后） | 将数据分两半在两棵互补二叉树上流水执行，兼顾 $O(\log N)$ 延迟与满带宽 |
| **朴素 Butterfly（课件）** | $(\log_2 N)\alpha$ | $(\log_2 N)\frac{M}{B}$ | 小消息延迟最低（仅 $\log_2 N$ 步），但整向量传输带宽放大 $\log_2 N$ 倍 |
| **Rabenseifner（递归减半-加倍）** | $2(\log_2 N)\alpha$ | $2\frac{N-1}{N}\frac{M}{B}$ | Reduce-Scatter 每次规模减半，All-Gather 每次加倍，理论上同时逼近延迟与带宽双下界（要求 $N$ 为 2 的幂且无拥塞全对分带宽） |

> **工程洞见**：NVIDIA **NCCL 2.4+** 正是基于上述 $\alpha$-$\beta$ 交叉点分析，在运行时根据消息字节数 $M$ 和节点数 $N$ 动态在 **Ring** 与 **Double-Binary Tree** 之间自动切换——小消息或超大规模节点选 Tree 以压低 $\alpha$ 跳数，大消息且中等规模节点选 Ring 以吃满链路带宽。

---

## 2. 反向传播梯度分桶与计算-通信重叠推导

即便使用了带宽最优的 Ring AllReduce，如果等到整个神经网络的反向传播（Backward Pass）彻底结束才发起 AllReduce，则单次迭代时间为：

$$T_{\text{iter, no-overlap}} = T_{\text{fwd}} + T_{\text{bwd}} + T_{\text{AllReduce}} + T_{\text{opt}}$$

在千兆/百吉比特以太网或跨节点 InfiniBand 集群上，$T_{\text{AllReduce}}$ 往往占据单步耗时的 $30\% \sim 60\%$。要将这部分通信从关键路径中彻底隐藏，核心武器是 **Backward Overlap（反向通信计算重叠）** 与 **Gradient Bucketing（梯度分桶）**。

### 2.1 逐层重叠的严格充要条件

设模型共有 $L$ 层（从输入层 $1$ 到输出层 $L$）。反向传播按逆序 $l = L, L-1, \dots, 1$ 推进：计算第 $l$ 层时，产出激活梯度 $\frac{\partial \mathcal{L}}{\partial a_{l-1}}$（供第 $l-1$ 层使用）以及权重梯度 $g_l = \frac{\partial \mathcal{L}}{\partial W_l}$。注意：$g_l$ **一旦生成就不再被任何后续反向层依赖**！因此可以立刻交由独立的 CUDA 通信流（NCCL Stream）发起跨卡归约，同时计算流（Compute Stream）无缝进入第 $l-1$ 层的反向算子。

为了使第 $l$ 层的梯度通信完全被第 $l-1$ 层的反向计算所掩盖（无通信队列积压导致同步停顿），逐层重叠的**局部充分条件**为：

$$T_{\text{comm, layer } l} \le T_{\text{bwd, layer } l-1}, \quad \forall\, l \in \{L, L-1, \dots, 2\}$$

若用 $\alpha$-$\beta$ 模型展开第 $l$ 层的 Ring AllReduce 时间（设该层梯度大小为 $M_l$ 字节），该重叠条件写为：

$$2(N - 1)\alpha + 2\frac{N - 1}{N}\frac{M_l}{B} \le T_{\text{bwd, layer } l-1}$$

进一步从全局流水视角看，即使某一层（如 Embedding 或大投影层）局部短暂超时，只要通信队列能在更浅层补回，则整个反向阶段除了**最后完成计算的最浅层（第 1 层）**无法与任何后续反向计算重叠外，其余通信完全被隐藏的充要条件为对所有后缀子段 $k \in \{2, \dots, L\}$ 满足：

$$\sum_{l=k}^{L} T_{\text{comm, layer } l} \le \sum_{l=k-1}^{L-1} T_{\text{bwd, layer } l}$$

### 2.2 为什么必须引入梯度分桶（Gradient Bucketing）？

如果严格按单个参数张量逐层触发 AllReduce，设模型有 $K$ 个参数张量（例如一个 96 层 Transformer 往往有超过 1000 个独立的 Weight/Bias/LayerNorm 张量），则累计固定启动延迟高达：

$$T_{\text{latency, per-tensor}} = K \cdot 2(N - 1)\alpha$$

其中大量 Bias/LayerNorm 张量仅几 KB，其带宽项微不足道，却白白支付了完整的 $2(N-1)\alpha$ 延迟与内核启动开销，并严重割裂网络 DMA 效率！

**PyTorch DDP 的解法——逆序梯度分桶（Bucket Size $S_b$，默认 25 MB）**：
将反向计算顺序上相邻的多个小张量连续打包进容量为 $S_b$ 字节的平坦缓冲区（Bucket），全模型共分为 $K_b = \lceil M / S_b \rceil$ 个桶（记为 $B_0, B_1, \dots, B_{K_b-1}$，其中 $B_0$ 最先算完，$B_{K_b-1}$ 最后算完）。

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

我们来量化 **Bucket 大小 $S_b$ 的精确数学权衡**：
- 若 $S_b$ 过小，桶数 $K_b = M / S_b$ 暴增，总启动延迟开销 $\frac{M}{S_b} \cdot 2(N-1)\alpha$ 增大，可能破坏重叠条件 $T_{\text{comm}}(S_b) \le T_{\text{bwd}}(S_b)$；
- 若 $S_b$ 过大（极端情况 $S_b = M$，即 1 个桶），虽然延迟次数最少，但**最后一个桶 $B_{K_b-1}$ 的通信时间完全暴露在反向传播结束后**，其暴露通信时间为：
  $$T_{\text{exposed}} = T_{\text{comm}}(S_b) = 2(N - 1)\alpha + 2\frac{N - 1}{N}\frac{S_b}{B}$$
- 更一般地，当计算流能完全掩盖前 $K_b - 1$ 个桶的通信时，额外暴露的系统开销由两项共同主导：**所有桶的启动延迟（若带宽吃紧则计入排队）与最后一个桶的尾暴露时间**。令桶内通信带宽项恰好小于桶内反向计算时间，并尽量使 $S_b$ 满足 $\frac{S_b}{N B} \gg \alpha$（保证单次 Ring 切片消息足够大以达到网络 80%+ 带宽利用率），即可得出工程最优分桶大小（通常在 $16\text{ MB} \sim 64\text{ MB}$ 之间，PyTorch DDP 默认取 `bucket_cap_mb = 25`）。

---

## 3. 显存墙深度拆解：ZeRO-1/2/3 与 PyTorch DDP / FSDP 显存账本

数据并行虽然把计算按 $N$ 路并行加速，但在显存上却是完全的“零扩展”——每张 GPU 都必须复制一整套模型状态。下面我们做最精确的字节级显存核算。

### 3.1 混合精度 Adam 显存公式（两种口径的严格对齐）

设模型参数总数为 $\Psi$（课件中记为 $M$）。现代大模型普遍采用**混合精度训练（FP16/BF16 计算 + FP32 主权重与 Adam 优化器状态）**：

| 状态张量 | 精度 | 每参数字节数 | 作用说明 |
| :--- | :---: | :---: | :--- |
| 模型参数（Parameters） | FP16 / BF16 | $2$ | 前向/反向 Tensor Core 高速矩阵乘 |
| 模型梯度（Gradients） | FP16 / BF16 | $2$ | 反向传播生成的低精度梯度 |
| FP32 主权重（Master Weights） | FP32 | $4$ | 防止 FP16 累加小更新量时发生下溢丢失 |
| Adam 一阶动量（Momentum $m_t$） | FP32 | $4$ | 梯度指数滑动平均 |
| Adam 二阶方差（Variance $v_t$） | FP32 | $4$ | 梯度平方指数滑动平均 |
| FP32 梯度副本（可选持久缓冲） | FP32 | $4$（或 $0$） | 课件 Slides 40–41 计入 $4\Psi$（如部分实现维护独立 FP32 梯度缓存）；DeepSpeed 原论文将梯度就地转 FP32 累加或融合更新，不单列持久 FP32 梯度缓冲（计 $0$） |

因此，记 FP32 优化器状态总字节数为 $K\Psi$：
- **本讲课件口径（Slide 41）**：$K = 16$，总模型状态为 $2\Psi + 2\Psi + 16\Psi = \mathbf{20\Psi}$ **字节**（1B 参数 $\to$ 20 GB/GPU）；
- **ZeRO 原论文经典口径（Rajbhandari et al., 2020）**：$K = 12$，总模型状态为 $2\Psi + 2\Psi + 12\Psi = \mathbf{16\Psi}$ **字节**（课件 Slide 30 中 GPT-3 175B 的 $175 \times 16 = 2800\text{ GB}$、BERT-Large $0.32 \times 16 = 5.12\text{ GB}$、GPT-2 $1.5 \times 16 = 24\text{ GB}$ 均精确采用 $16\Psi$ 口径！）。

> **细节洞察**：注意课件 Slide 30 表格使用的是 $16\Psi$ 口径（$175\text{B} \times 16\text{ B} = 2800\text{ GB}$），而 Slide 41 的 DeepSpeed 讲解图包含了持久 FP32 梯度缓冲，给出 $20\Psi$ 口径。在工程容量规划时，统一写成通式 $4\Psi + K\Psi$（其中 $K \in \{12, 16\}$），即可无歧义覆盖两种实现！

### 3.2 ZeRO-1/2/3 与 PyTorch DDP / FSDP 显存及通信全景对比

ZeRO 将这三块完全冗余的状态分三个阶段切分到 $N$ 张 GPU 上，下表将 ZeRO 各阶段与 PyTorch 工业界主流并行库直接映射：

| 方案（DeepSpeed / PyTorch 对应） | 切分对象 | 单卡模型状态显存（字节） | 单卡通信原语分解 | 每步单卡总通信量（FP16 字节，参数量 $\Psi$） | 通信倍数（相对 DDP） |
| :--- | :--- | :---: | :--- | :---: | :---: |
| **Baseline DP / PyTorch DDP** | 无（全复制） | $2\Psi + 2\Psi + K\Psi$ | 反向：1 次 AllReduce（= RS + AG） | $2 \cdot (2\Psi) = 4\Psi$（即 $2\Psi$ 个参数） | $1.0\times$ |
| **ZeRO Stage 1**（$P_{os}$） | 仅优化器状态 | $2\Psi + 2\Psi + \frac{K\Psi}{N}$ | 反向：Reduce-Scatter 梯度（或 AllReduce）<br>更新后：AllGather 新 FP16 参数 | $2\Psi$（RS）$+ 2\Psi$（AG）$= 4\Psi$（$2\Psi$ 个参数） | **$1.0\times$** |
| **ZeRO Stage 2 / FSDP `SHARD_GRAD_OP`**（$P_{os+g}$） | 优化器状态 + 梯度 | $2\Psi + \frac{(2 + K)\Psi}{N}$ | 反向逐层：Reduce-Scatter 梯度并释放非本地分片<br>更新后：AllGather 新 FP16 参数 | $2\Psi$（RS）$+ 2\Psi$（AG）$= 4\Psi$（$2\Psi$ 个参数） | **$1.0\times$** |
| **ZeRO Stage 3 / PyTorch FSDP `FULL_SHARD`**（$P_{os+g+p}$） | 优化器状态 + 梯度 + 参数 | $\frac{(4 + K)\Psi}{N}$ | 前向逐层：AllGather 参数（用后即弃）<br>反向逐层：AllGather 参数（用后即弃）+ Reduce-Scatter 梯度 | $2\Psi$（Fwd AG）$+ 2\Psi$（Bwd AG）$+ 2\Psi$（Bwd RS）$= 6\Psi$（$3\Psi$ 个参数） | **$1.5\times$** |

*(注：表中精确值均带因子 $\frac{N-1}{N}$，当 $N$ 较大时近似为 $1$；FP16 每参数占 2 字节，故传递 $\Psi$ 个参数对应 $2\Psi$ 字节。)*

![图 21-2：ZeRO Stage 2 反向传播中逐层归约与释放梯度示意（Slide 70）。归约后仅负责该层参数更新的 GPU 保留梯度，非负责卡立即释放显存。](/assets/images/21_parallel_deep_learning_data_parallel_s70.png)

![图 21-3：ZeRO Stage 2 反向传播完成后的显存分布（Slide 73）。GPU0 仅保存前 8 层梯度与优化器状态，GPU1 仅保存后 8 层梯度与优化器状态。](/assets/images/21_parallel_deep_learning_data_parallel_s73.png)

<div class="callout" markdown="1">
**为什么 ZeRO Stage 1 和 Stage 2 的通信量与标准 DDP 完全相同（$1.0\times$）？**

回顾第 1 节：一次 Ring AllReduce 恰好等于 **1 次 Reduce-Scatter（$\frac{N-1}{N} \cdot 2\Psi$ 字节）+ 1 次 All-Gather（$\frac{N-1}{N} \cdot 2\Psi$ 字节）**。

- 在标准 DDP 中，这两步都在反向传播中用于梯度归约与广播；
- 在 ZeRO Stage 2 中，反向传播**只做 Reduce-Scatter**（每张卡只拿自己负责的那 $1/N$ 归约后梯度，其余立刻丢弃！），本地更新完自己负责的那 $1/N$ 参数后，再执行一次 **All-Gather** 把更新后的 FP16 参数拼完整。

总通信量依然是 **1 次 RS + 1 次 AG**，没有任何额外带宽成本，却直接把优化器状态和梯度的显存降低了 $N$ 倍！这也是为什么在现代大规模训练中，**ZeRO-1/2 几乎是“零代价免费午餐”**；而 ZeRO-3 / FSDP 仅多了前向传播那一次参数 AllGather（+$0.5\times$ 通信量），且可通过**异步预取（Prefetching）**将第 $l+1$ 层参数的 AllGather 与第 $l$ 层的前向 GEMM 重叠，从而在极低吞吐损失下实现模型状态显存的 $N\times$ 彻底切分。
</div>

### 3.3 实战显存账本：GPT-3 175B（$K=12$ 口径，单卡 80 GB HBM）

| 配置（$\Psi = 175\text{B}$） | Baseline DDP | ZeRO-1 | ZeRO-2（FSDP `SHARD_GRAD_OP`） | ZeRO-3（FSDP `FULL_SHARD`） |
| :--- | :---: | :---: | :---: | :---: |
| **$N = 64$ 张 80 GB GPU** | 2800 GB（OOM） | $700 + 32.8 = 732.8\text{ GB}$（OOM） | $350 + 38.3 = 388.3\text{ GB}$（OOM） | **$43.75\text{ GB}$**（可装入，余 36 GB 给激活值） |
| **$N = 512$ 张 80 GB GPU** | 2800 GB（OOM） | $700 + 4.1 = 704.1\text{ GB}$（OOM） | $350 + 4.8 = 354.8\text{ GB}$（OOM） | **$5.47\text{ GB}$**（模型状态极轻，绝大部分显存留给长序列激活值） |

---

## 4. 异步 SGD 的陈旧梯度收敛证明、Hogwild! 与 Backup Workers

同步数据并行虽然数学语义干净，但在多机集群中面临严重的**慢节点（Straggler）木桶效应**：单步迭代时间取决于 $N$ 个节点中的最大值 $T_{\text{sync}} = \max_{1 \le i \le N} T_i$。异步训练（Asynchronous SGD）试图彻底移除同步屏障，但其致命代价是**梯度陈旧性（Staleness）**。

![图 21-4：异步数据并行训练五大核心特性（Slide 85），明确警示了参数陈旧性（Staleness）带来的更新过期问题。](/assets/images/21_parallel_deep_learning_data_parallel_s85.png)

### 4.1 有界陈旧性（Bounded Staleness）下异步 SGD 的收敛方差证明

设目标函数 $F(w)$ 为 **$L$-光滑函数**（即梯度满足 Lipschitz 连续性：$\|\nabla F(x) - \nabla F(y)\|_2 \le L\|x - y\|_2$），且随机梯度 $g(w; \xi)$ 是无偏估计 $\mathbb{E}[g(w; \xi)] = \nabla F(w)$，方差有界 $\mathbb{E}[\|g(w; \xi) - \nabla F(w)\|^2] \le \sigma^2$。

在异步 SGD 中，第 $t$ 次全局参数更新所使用的随机梯度是在 $\tau_t$ 步之前的陈旧参数 $w_{t - \tau_t}$ 上计算的，假设最大延迟有界 $0 \le \tau_t \le \tau_{\max}$（在 $N$ 个同构 Worker 系统中，$\tau_{\max} = \Theta(N)$）：

$$w_{t+1} = w_t - \eta\, g_t, \quad g_t = g(w_{t - \tau_t}; \xi_t)$$

**Step 1：应用 $L$-光滑下降引理（Descent Lemma）**

$$F(w_{t+1}) \le F(w_t) - \eta \langle \nabla F(w_t), g_t \rangle + \frac{L\eta^2}{2}\|g_t\|^2$$

对随机样本 $\xi_t$ 取条件期望（记 $\bar{g}_t = \nabla F(w_{t-\tau_t})$），利用 $\mathbb{E}[\|g_t\|^2] = \|\bar{g}_t\|^2 + \mathbb{E}[\|g_t - \bar{g}_t\|^2] \le \|\bar{g}_t\|^2 + \sigma^2$：

$$\mathbb{E}_t[F(w_{t+1})] \le F(w_t) - \eta \langle \nabla F(w_t), \nabla F(w_{t-\tau_t}) \rangle + \frac{L\eta^2}{2}\|\nabla F(w_{t-\tau_t})\|^2 + \frac{L\eta^2}{2}\sigma^2$$

**Step 2：分解陈旧梯度内积项**

利用恒等式 $2\langle a, b \rangle = \|a\|^2 + \|b\|^2 - \|a - b\|^2$，将内积精确展开：

$$-\eta \langle \nabla F(w_t), \nabla F(w_{t-\tau_t}) \rangle = -\frac{\eta}{2}\|\nabla F(w_t)\|^2 - \frac{\eta}{2}\|\nabla F(w_{t-\tau_t})\|^2 + \frac{\eta}{2}\|\nabla F(w_t) - \nabla F(w_{t-\tau_t})\|^2$$

代入 Step 1 并利用 $L$-光滑性 $\|\nabla F(w_t) - \nabla F(w_{t-\tau_t})\|^2 \le L^2 \|w_t - w_{t-\tau_t}\|^2$：

$$\mathbb{E}_t[F(w_{t+1})] \le F(w_t) - \frac{\eta}{2}\|\nabla F(w_t)\|^2 - \frac{\eta}{2}(1 - L\eta)\|\nabla F(w_{t-\tau_t})\|^2 + \frac{\eta L^2}{2}\|w_t - w_{t-\tau_t}\|^2 + \frac{L\eta^2}{2}\sigma^2$$

**Step 3：用 Cauchy-Schwarz 不等式界定参数漂移量 $\|w_t - w_{t-\tau_t}\|^2$**

由于 $w_t - w_{t-\tau_t} = -\eta \sum_{k=t-\tau_t}^{t-1} g_k$，应用 Cauchy-Schwarz 不等式 $\left\|\sum_{k=1}^{\tau_t} v_k\right\|^2 \le \tau_t \sum_{k=1}^{\tau_t} \|v_k\|^2$ 并对全部历史取全期望：

$$\mathbb{E}\left[\|w_t - w_{t-\tau_t}\|^2\right] \le \eta^2 \tau_t \sum_{k=t-\tau_t}^{t-1} \mathbb{E}[\|g_k\|^2] \le \eta^2 \tau_{\max} \sum_{k=t-\tau_{\max}}^{t-1} \left(\mathbb{E}[\|\nabla F(w_{k-\tau_k})\|^2] + \sigma^2\right)$$

将漂移界代入 Step 2，并对 $t = 0, \dots, T-1$ 求和，每一项 $\mathbb{E}[\|\nabla F(w_{k-\tau_k})\|^2]$ 在外层求和中最多被重复累加 $\tau_{\max}$ 次，由此得到核心下降不等式：

$$\frac{\eta}{2}\sum_{t=0}^{T-1}\mathbb{E}[\|\nabla F(w_t)\|^2] \le F(w_0) - F^* - \frac{\eta}{2}\underbrace{\left(1 - L\eta - \eta^2 L^2 \tau_{\max}^2\right)}_{\text{必须} \ge 0 \text{ 才能保证不发散！}}\sum_{t=0}^{T-1}\mathbb{E}[\|\nabla F(w_{t-\tau_t})\|^2] + T\left(\frac{L\eta^2}{2}\sigma^2 + \underbrace{\frac{\eta^3 L^2 \tau_{\max}^2}{2}\sigma^2}_{\text{陈旧性注入的额外方差项！}}\right)$$

<div class="callout" markdown="1">
**证明揭示的两大硬件级灾难后果**

1. **步长被迫按 $1/\tau_{\max}$ 萎缩**：为保证括号内稳定性条件 $1 - L\eta - \eta^2 L^2 \tau_{\max}^2 \ge 0$ 成立，学习率必须受限于 $\eta \le O\left(\frac{1}{L \tau_{\max}}\right) = O\left(\frac{1}{LN}\right)$！也就是说，Worker 数量扩大 $N$ 倍带来的吞吐提升，被被迫缩小 $N$ 倍的有效步长几乎完全抵消。
2. **二阶陈旧方差放大**：即使步长足够小，陈旧梯度仍注入了正比于 $\eta^3 L^2 \tau_{\max}^2 \sigma^2$ 的额外噪声惩罚，在深度神经网络高度非凸、强耦合的参数空间中直接表现为**验证集精度显著掉点或训练震荡发散**。
</div>

### 4.2 为什么 Hogwild! 能在特定场景奏效，而现代深度神经网络不行？

**Hogwild!**（Recht et al., 2011）允许共享内存多核 CPU 上的多个线程**完全不加锁（Lock-Free）**地异步读取并就地覆写参数向量 $w$。它之所以能证明近线性加速比，依赖于一个极其苛刻的假设——**梯度极度稀疏（Sparse Updates）**：每次更新仅触碰参数向量中极小比例的坐标（例如推荐系统矩阵分解、稀疏词袋逻辑回归），因此并发线程同时写入同一坐标的冲突概率 $\Delta \ll 1$，等效陈旧度极低。

但在现代 **Dense DNN / Transformer** 中，每一个训练样本的反向传播几乎都会产生**全稠密梯度**（触碰绝大多数权重矩阵的全部元素），坐标冲突概率接近 $100\%$，Hogwild! 的无锁稀疏前提完全失效。

### 4.3 Backup Workers 的顺序统计量加速原理

TensorFlow 提出的 **Backup Workers**（启动 $n = m + b$ 个 Worker，每步仅等最先完成的 $m$ 个，丢弃最慢的 $b$ 个）完美避开了异步陈旧梯度陷阱，同时削平了同步长尾。从顺序统计量（Order Statistics）看：
- 设单 Worker 迭代耗时 $T_i$ 独立同分布，常服从带重尾的分布（例如基础计算时间 $T_0$ 加上指数/帕累托网络抖动延迟 $\text{Exp}(\lambda)$）；
- 无备份时，同步步长耗时为第 $m$ 阶最大值期望 $\mathbb{E}[T_{(m:m)}] = T_0 + \frac{1}{\lambda}H_m \approx T_0 + \frac{\ln m}{\lambda}$；
- 加入 $b$ 个备份后（总计 $n = m + b$），同步步长耗时骤降为第 $m$ 阶顺序统计量期望：
  $$\mathbb{E}[T_{(m:m+b)}] = T_0 + \frac{1}{\lambda}(H_{m+b} - H_b) \approx T_0 + \frac{1}{\lambda}\ln\left(1 + \frac{m}{b}\right)$$
- 例如当 $m = 100$ 时，仅增加 $b = 5$（5% 额外算力开销）个备份节点，即可将尾延迟因子从 $\ln 100 \approx 4.61$ 压缩至 $\ln(21) \approx 3.04$；若存在极少数严重故障卡顿的慢节点（耗时 $10\times$），Backup Workers 更是直接将其彻底从关键路径剔除，且保留的 $m$ 份随机样本梯度保持**严格无偏且陈旧度 $\tau = 0$**。

---

## 5. 大 Batch 训练的优化与泛化边界推导

同步数据并行将 GPU 数量从 $1$ 扩展至 $k$ 时，若保持单卡微批次 $b$ 不变以维持高计算利用率（Arithmetic Intensity），全局批大小必然扩大为 $B = kb$。虽然随机梯度方差随批大小线性降低：

$$\text{Var}\left(\bar{g}_B\right) = \frac{1}{B}\text{Var}(g_1) = \frac{\sigma^2}{kb}$$

但这并不意味着无限增大 $k$ 就能线性缩短达到目标精度的总训练时间。

### 5.1 线性学习率缩放法则（Linear Scaling Rule）与预热（Warmup）推导

对比以下两种更新方式，起始点均为 $w_t$：
- **方式 A（$k$ 次小 Batch 串行更新，批大小 $b$，学习率 $\eta$）**：
  $$w_{t+k} = w_t - \eta \sum_{j=0}^{k-1} \frac{1}{b} \sum_{x \in \mathcal{B}_j} \nabla l(x; w_{t+j})$$
- **方式 B（1 次大 Batch 同步更新，批大小 $kb$，学习率 $\hat{\eta}$）**：
  $$\hat{w}_{t+1} = w_t - \hat{\eta} \frac{1}{kb} \sum_{j=0}^{k-1} \sum_{x \in \mathcal{B}_j} \nabla l(x; w_t)$$

假设在连续 $k$ 步的微小邻域内，参数梯度变化不大，即满足局部平坦假设 $\nabla l(x; w_{t+j}) \approx \nabla l(x; w_t)$（$0 \le j < k$）。此时令 $w_{t+k} \approx \hat{w}_{t+1}$，直接解出：

$$\frac{\hat{\eta}}{kb} = \frac{\eta}{b} \implies \hat{\eta} = k \cdot \eta$$

这就是 Goyal et al. (2017) 著名的 **Linear Scaling Rule**。同时该推导立刻暴露了它的**两大失效边界**：
1. **训练初期曲率剧变**：随机初始化附近损失曲面极陡，$\nabla l(x; w_{t+j}) \approx \nabla l(x; w_t)$ 严重不成立，直接施加 $k\eta$ 会引发第一步就飞出稳定域 $\implies$ 必须配合 **Gradual Warmup**，在前几个 Epoch 内将学习率从 $\eta_{\min}$ 线性抬升至 $k\eta$。
2. **层间梯度尺度失衡与临界批大小（Critical Batch Size）**：
   - 不同层的参数范数 $\|w_l\|_2$ 与梯度范数 $\|\nabla L(w_l)\|_2$ 比值悬殊，需要 **LARS / LAMB** 逐层信任比 $\lambda_l = \frac{\|w_l\|_2}{\|\nabla L(w_l)\|_2 + \beta \|w_l\|_2}$ 将每层的相对更新步幅 $\|\Delta w_l\|/\|w_l\|$ 锁定在安全范围内；
   - 存在信息论意义上的**临界批大小（Critical Batch Size，McCandlish et al., 2018）** $B_{\text{crit}} = \frac{\text{tr}(\Sigma)}{\|\nabla F(w)\|^2}$（噪声尺度，即梯度协方差迹与真实梯度平方范数之比）：当 $B \ll B_{\text{crit}}$ 时，梯度被噪声主导，增大 Batch 带来近线性加速；当 $B \gg B_{\text{crit}}$ 时，继续增大 Batch 几乎不再降低梯度估计误差，呈现严重的边际收益递减与泛化退化（倾向收敛至泛化较差的尖锐极小值 Sharp Minima）。这决定了**纯数据并行的扩展上限**，也自然引出下一讲（Lecture 23）的**张量模型并行与流水线并行**！

---

## 6. 深度工程思考与综合计算演练

{% details 演练 1：$\alpha$-$\beta$ 模型定量对比 Parameter Server、Ring 与 Tree AllReduce 的性能交叉点 %}
**题目**：
某 8 节点集群共有 $N = 64$ 张 GPU（每张 GPU 拥有有效单向网络带宽 $B = 25\text{ GB/s}$，单跳固定消息延迟 $\alpha = 10\,\mu\text{s}$）。现在需对一个 FP16 梯度张量执行同步归约：
1. 当梯度张量大小 $M = 2\text{ GB}$（对应 1B 参数模型）时，分别计算共置 Parameter Server、Ring AllReduce 与朴素（未流水化）Tree AllReduce 的理论通信耗时；
2. 求 Ring AllReduce 相比朴素 Tree AllReduce 更快的最小消息大小临界点 $M^*$；
3. 当 $M = 1\text{ MB}$ 且集群扩大至 $N = 1024$ 张 GPU 时，Ring 与朴素 Tree 谁更快？为什么？

**完整推导与解答**：
1. **$N = 64, M = 2\text{ GB}, B = 25\text{ GB/s}, \alpha = 10\,\mu\text{s} = 10^{-5}\text{ s}$**：
   - 单份完整梯度传输时间：$\frac{M}{B} = \frac{2\text{ GB}}{25\text{ GB/s}} = 0.08\text{ s} = 80\text{ ms}$。
   - **共置 Parameter Server**：
     $$T_{\text{PS}} = 2\alpha + 2(N - 1)\frac{M}{B} = 0.02\text{ ms} + 2 \times 63 \times 80\text{ ms} = 10080.02\text{ ms} \approx \mathbf{10.08\text{ s}}$$
   - **Ring AllReduce**：
     $$T_{\text{Ring}} = 2(N - 1)\alpha + 2\frac{N - 1}{N}\frac{M}{B} = 2(63)(0.01\text{ ms}) + 2\left(\frac{63}{64}\right)(80\text{ ms}) = 1.26\text{ ms} + 157.50\text{ ms} = \mathbf{158.76\text{ ms}}$$
   - **朴素 Tree AllReduce**（$\log_2 64 = 6$）：
     $$T_{\text{Tree}} = 2(\log_2 N)\alpha + 2(\log_2 N)\frac{M}{B} = 12(0.01\text{ ms}) + 12(80\text{ ms}) = 0.12\text{ ms} + 960\text{ ms} = \mathbf{960.12\text{ ms}}$$
   - 对比可见：大消息下 Ring AllReduce 比 Tree 快 **$6.05\times$**，比 Parameter Server 快 **$63.5\times$**！

2. **求 $T_{\text{Ring}} < T_{\text{Tree}}$ 的临界消息大小 $M^*$**：
   $$2(N - 1)\alpha + 2\frac{N - 1}{N}\frac{M}{B} < 2(\log_2 N)\alpha + 2(\log_2 N)\frac{M}{B}$$
   移项整理：
   $$2\left(N - 1 - \log_2 N\right)\alpha < 2\left(\log_2 N - \frac{N - 1}{N}\right)\frac{M}{B}$$
   $$M^* = \frac{N - 1 - \log_2 N}{\log_2 N - \frac{N-1}{N}} \cdot \alpha B$$
   代入 $N = 64, \alpha B = 10^{-5}\text{ s} \times 25 \times 10^9\text{ B/s} = 2.5 \times 10^5\text{ B} = 250\text{ KB}$：
   $$M^* = \frac{63 - 6}{6 - 0.984375} \times 250\text{ KB} = \frac{57}{5.015625} \times 250\text{ KB} \approx \mathbf{2.84\text{ MB}}$$
   即当单次 AllReduce 消息小于 $2.84\text{ MB}$ 时，Ring 的 $2(N-1)\alpha$ 延迟惩罚反超其带宽优势！

3. **小消息超大规模场景（$M = 1\text{ MB}, N = 1024, \log_2 N = 10$）**：
   - $\frac{M}{B} = \frac{10^6}{2.5 \times 10^{10}} = 0.04\text{ ms}$。
   - **Ring AllReduce**：$T_{\text{Ring}} = 2(1023)(0.01\text{ ms}) + 2\frac{1023}{1024}(0.04\text{ ms}) = 20.46 + 0.08 = \mathbf{20.54\text{ ms}}$（99.6% 耗时全浪费在延迟 $\alpha$ 上！）。
   - **朴素 Tree AllReduce**：$T_{\text{Tree}} = 20(0.01\text{ ms}) + 20(0.04\text{ ms}) = 0.20 + 0.80 = \mathbf{1.00\text{ ms}}$。
   - 此时 Tree 比 Ring 快 **$20.5\times$**。这也从数学上解释了为何 PyTorch DDP 必须使用 **Gradient Bucketing**（把大量小层合并至 25 MB 以上以越过 $M^*$），以及为何 NCCL 在大规模集群上采用 **Double-Binary Tree**！
{% enddetails %}

{% details 演练 2：反向传播梯度分桶（Gradient Bucketing）重叠条件与最优桶大小分析 %}
**题目**：
一个深度模型总 FP16 梯度大小 $M = 500\text{ MB}$，均匀分布在若干层中，整个反向传播总计算时间为 $T_{\text{bwd}} = 40\text{ ms}$（近似按字节均匀分配，即每计算 $S$ MB 梯度耗时 $0.08 S\text{ ms}$）。在 $N = 16$ 张 GPU 上使用 Ring AllReduce（$B = 50\text{ GB/s}$，$\alpha = 15\,\mu\text{s}$）：
1. 若不使用分桶重叠（反向结束后一次性 AllReduce），反向+通信总耗时是多少？
2. 若划分为 $K_b$ 个均匀的桶（每桶大小 $S_b = M / K_b$），写出单桶通信时间 $T_{\text{comm}}(S_b)$ 与单桶反向计算时间 $T_{\text{bwd}}(S_b)$，检验能否满足完全重叠条件 $T_{\text{comm}}(S_b) \le T_{\text{bwd}}(S_b)$？
3. 分别计算 $S_b = 5\text{ MB}$、$S_b = 25\text{ MB}$、$S_b = 100\text{ MB}$ 时的反向+通信总耗时，找出最优桶大小 $S_b^*$ 的闭式解。

**完整推导与解答**：
1. **无重叠基线**：
   - Ring 启动延迟项：$2(N-1)\alpha = 2 \times 15 \times 0.015\text{ ms} = 0.45\text{ ms}$。
   - Ring 带宽项：$2\frac{15}{16}\frac{500\text{ MB}}{50000\text{ MB/s}} = 1.875 \times 10\text{ ms} = 18.75\text{ ms}$。
   - 一次性 AllReduce 总耗时：$0.45 + 18.75 = 19.20\text{ ms}$。
   - 无重叠总耗时：$40 + 19.20 = \mathbf{59.20\text{ ms}}$。

2. **分桶重叠条件检验**：
   - 单桶通信时间（$S_b$ 单位 MB）：
     $$T_{\text{comm}}(S_b) = 0.45 + 1.875 \times \frac{S_b}{50} = 0.45 + 0.0375\,S_b\text{ (ms)}$$
   - 单桶反向计算时间：
     $$T_{\text{bwd}}(S_b) = 0.08\,S_b\text{ (ms)}$$
   - 令 $T_{\text{comm}}(S_b) \le T_{\text{bwd}}(S_b)$：
     $$0.45 + 0.0375\,S_b \le 0.08\,S_b \implies 0.0425\,S_b \ge 0.45 \implies S_b \ge \mathbf{10.59\text{ MB}}$$
   - **关键物理含义**：
     - 当 $S_b \ge 10.59\text{ MB}$ 时，**计算主导（Compute-bound）**，前 $K_b - 1$ 个桶的通信全部被下一桶的反向计算完美隐藏，最终总耗时仅暴露**最后一个桶的通信时间**：
       $$T_{\text{total}}(S_b) = T_{\text{bwd}} + T_{\text{comm}}(S_b) = 40 + 0.45 + 0.0375\,S_b$$
     - 当 $S_b < 10.59\text{ MB}$ 时，**通信队列主导（Comm-bound）**，由于每个桶都必须支付 $0.45\text{ ms}$ 固定延迟，通信流来不及消化，总耗时变为“第一桶计算时间 + 全部 $K_b$ 个桶的串行通信时间”：
       $$T_{\text{total}}(S_b) = T_{\text{bwd}}(S_b) + \frac{M}{S_b}T_{\text{comm}}(S_b) = 0.08\,S_b + \frac{500}{S_b}(0.45) + 18.75 = 18.75 + 0.08\,S_b + \frac{225}{S_b}$$

3. **三组桶大小的对比与最优解**：
   - $S_b = 5\text{ MB} < 10.59\text{ MB}$（通信拥堵！100 个桶累积延迟高达 $45\text{ ms}$）：
     $$T_{\text{total}}(5) = 18.75 + 0.40 + 45 = \mathbf{64.15\text{ ms}}$$（反而比不重叠还慢！）
   - $S_b = 25\text{ MB} \ge 10.59\text{ MB}$（PyTorch DDP 默认值）：
     $$T_{\text{total}}(25) = 40 + 0.45 + 0.9375 = \mathbf{41.39\text{ ms}}$$（仅暴露 1.39 ms，隐藏了 92.8% 的通信！）
   - $S_b = 100\text{ MB} \ge 10.59\text{ MB}$（尾暴露过大）：
     $$T_{\text{total}}(100) = 40 + 0.45 + 3.75 = \mathbf{44.20\text{ ms}}$$
   - **理论全局最优桶大小**恰恰落在两段函数的交界处 **$S_b^* = 10.59\text{ MB}$**，此时总耗时低至 **$40.85\text{ ms}$**（通信几乎被完全掩盖！）。工程上通常略大于临界点（如 16–25 MB）以留出层间计算不均匀的余量。
{% enddetails %}

{% details 演练 3：70B 大语言模型在 H100 集群上的 ZeRO-1/2/3（FSDP）显存与通信容量规划 %}
**题目**：
现有一套由 $N = 32$ 张 NVIDIA H100 80 GB GPU 组成的训练集群（4 节点 $\times$ 8 卡，假设跨机聚合 AllReduce/AllGather 有效带宽 $B = 40\text{ GB/s}$），计划使用混合精度 Adam（按经典 ZeRO 口径 $K = 12$，即单卡基线模型状态 $16\Psi$ 字节）训练一个 $\Psi = 70\text{B}$ 参数的大语言模型。假设每张 GPU 上前向激活值（含梯度检查点 Activation Checkpointing）与框架临时缓存固定消耗 $24\text{ GB}$ 显存，单卡每步前向+反向纯计算时间为 $T_{\text{comp}} = 1.2\text{ s}$。
1. 分别计算 Baseline DDP、ZeRO-1、ZeRO-2、ZeRO-3（PyTorch FSDP `FULL_SHARD`）下的单卡总显存需求，哪些方案能装入 80 GB 显存？
2. 对可行的方案，计算每步迭代的理论总通信时间（忽略延迟 $\alpha$），并分析不重叠与开启异步 Prefetch 最大重叠下的硬件算力利用率（相对纯计算时间占比），指出当前配置的根本瓶颈及工程破局方案。

**完整推导与解答**：
1. **显存容量核算（$\Psi = 70 \times 10^9$，按十进制 GB 计）**：
   - FP16 参数：$2\Psi = 140\text{ GB}$；
   - FP16 梯度：$2\Psi = 140\text{ GB}$；
   - FP32 优化器状态：$12\Psi = 840\text{ GB}$；
   - 总模型状态：$16\Psi = 1120\text{ GB}$；
   - 激活值 + 框架开销：$24\text{ GB/GPU}$。
   - 逐项对比（$N = 32$）：
     - **Baseline DDP**：$1120 + 24 = \mathbf{1144\text{ GB}}$ $\to$ **严重 OOM**。
     - **ZeRO-1**：$140 + 140 + \frac{840}{32} + 24 = 280 + 26.25 + 24 = \mathbf{330.25\text{ GB}}$ $\to$ **OOM**。
     - **ZeRO-2（FSDP `SHARD_GRAD_OP`）**：$140 + \frac{140 + 840}{32} + 24 = 140 + 30.625 + 24 = \mathbf{194.63\text{ GB}}$ $\to$ **OOM**（仅 FP16 参数就高达 140 GB，远超单卡 80 GB！）。
     - **ZeRO-3（FSDP `FULL_SHARD`）**：$\frac{1120}{32} + 24 = 35.0 + 24 = \mathbf{59.0\text{ GB}} \le 80\text{ GB}$ $\to$ **唯一可行方案**！且剩余约 21 GB 显存余量，可用于存放预取的当前层+下一层完整参数分片与通信缓冲区。

2. **ZeRO-3 通信时间与算力利用率评估**：
   - 每步单卡通信总字节数（FP16 权重与梯度各占 $2\Psi = 140\text{ GB}$）：
     - 前向 AllGather：$\frac{N-1}{N} \cdot 2\Psi = \frac{31}{32} \times 140 = 135.625\text{ GB}$；
     - 反向 AllGather：$\frac{N-1}{N} \cdot 2\Psi = 135.625\text{ GB}$；
     - 反向 Reduce-Scatter：$\frac{N-1}{N} \cdot 2\Psi = 135.625\text{ GB}$；
     - 单卡总通信字节量：$3 \times 135.625 = \mathbf{406.875\text{ GB}}$。
   - 理论纯通信耗时：
     $$T_{\text{comm}} = \frac{406.875\text{ GB}}{40\text{ GB/s}} \approx \mathbf{10.17\text{ s}}$$
   - **算力利用率与瓶颈诊断**：
     - **不重叠时**：总步长 $T_{\text{comp}} + T_{\text{comm}} = 1.2 + 10.17 = 11.37\text{ s}$，算力利用率仅 $\frac{1.2}{11.37} \approx \mathbf{10.6\%}$；
     - **开启异步 Prefetch 最大重叠时**：注意 $T_{\text{comm}} = 10.17\text{ s}$ 远大于单步计算时间 $T_{\text{comp}} = 1.2\text{ s}$！计算时间最多只能掩盖 $1.2\text{ s}$ 的通信（系统彻底陷入 **Network-Bound**），总步长仍受限于 $\max(T_{\text{comp}}, T_{\text{comm}}) \approx 10.17\text{ s}$，算力利用率上限仅 $\frac{1.2}{10.17} \approx \mathbf{11.8\%}$！
     - **如何破局？** 必须通过增大单卡微批次或采用 **Gradient Accumulation（梯度累积）** 拉高单步计算量 $T_{\text{comp}}$（或结合 **HSDP 混合分片**，仅在节点内高速 NVLink 900 GB/s 上做 FSDP 全切分，跨节点仅做常规 DDP 梯度同步），或者引入下一讲的 **3D 并行（张量并行 + 流水线并行 + 数据并行）** 降低跨节点高频通信压力！
{% enddetails %}
