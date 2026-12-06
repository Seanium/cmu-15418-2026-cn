如果说 Lecture 10 解决了“多核缓存一致性在逻辑上需要满足什么不变量（SWMR 与 Data-Value Invariant）”以及“小规模总线上如何通过监听（Snooping）维护 MESI”，那么本讲（Lecture 11）解决的则是现代百核 Xeon 集群、多路 cc-NUMA 服务器与片上 Mesh NoC 绕不开的工程核心问题：**当处理器核心数 $P$ 从 4 扩展到 64、256 乃至 1024 时，如何在彻底取消广播的前提下，以可接受的片上/内存存储开销与 3-Hop 低延迟维持全局硬件缓存一致性？**

本精学版按体系结构工程师的实战视角展开：先量化推导监听协议的 $O(P^2)$ 扩展墙，再结合交互式状态机深度剖析分布式目录架构与显式 Ack 机制，随后通过 **3-Hop vs 4-Hop 时序图**揭示真实硬件竞态（如 Dirty Writeback 与转发请求撞车），最后完整推导全位向量、有限指针、链表稀疏目录与片上 Snoop Filter 的存储开销公式，并以 Intel Ring/Mesh/QPI 工业实践与 3 道硬核推导演练题收尾。

---

## 一、系统定位与瓶颈量化：为什么监听协议撞上 $O(P^2)$ 扩展墙？

在 Lecture 10 的总线监听协议中，每次缓存缺失都需要将 `BusRd` / `BusRdX` 广播到所有核心。这种设计在 $P \le 8$ 时极其优雅，但从硬件微架构视角看，它在三个维度上同时崩塌：

### 1.1 $O(P^2)$ 监听标签查表风暴推导

假设系统包含 $P$ 个处理器核心，每个核心在单位时间内因私有缓存缺失向互连发起平均 $\lambda$ 次一致性事务：

- **全系统一致性请求到达率**：$\Lambda_{\text{total}} = P \cdot \lambda$（线性增长 $O(P)$）。
- **单次广播触发的监听查表次数**：每条广播事务必须由其余 $P - 1$ 个核心的缓存控制器并行查验本地 Tag Array，确认是否命中并执行状态迁移。
- **全系统单位时间总监听标签查询数（Aggregate Snoop Lookups）**：

$$N_{\text{snoop\_lookups}} = P \cdot \lambda \cdot (P - 1) = \Theta(P^2 \cdot \lambda)$$

- **单核缓存标签端口压力**：仅单个核心的 L1/L2 Tag Array 每秒就必须吞吐 $(P - 1)\lambda$ 次外部监听查询。当 $P = 128$ 时，即便单核每 100 周期仅缺失 1 次，每个核心平均每周期都会收到 $>1.2$ 次外部监听探针！为了不阻塞处理器流水线正常的 Load/Store 查表，硬件被迫复制**双份标签阵列（Duplicate Tag Array）**或增加多端口 SRAM，面积与动态功耗呈平方级失控。

### 1.2 互连物理墙与 cc-NUMA 局部性瓦解

除了 Tag 端口饱和，物理互连层同样无法支撑高核数广播：

1. **共享总线的电气与仲裁极限**：总线负载电容随挂载节点数 $P$ 线性增加，信号传播延迟与驱动功耗急剧恶化，且全局串行总线本身吞吐上限固定（$O(1)$），无法随 $P$ 扩展。
2. **cc-NUMA 局部性被广播彻底抵消**：在分布式共享内存（DSM / cc-NUMA）架构中，将物理内存分片就近绑定到各个节点原本可提供 $O(P)$ 的聚合内存带宽；但如果一次本地内存访问仍须向全系统 $P-1$ 个远程节点广播监听，远程互连延迟与带宽将瞬间淹没本地访存优势。
3. **层次化监听（Hierarchical Snoop）的结构性缺陷**：将总线组织成树形层次虽然缓解了叶节点的电容负载，但跨子树访问必须全部汇聚至树根，**根节点互连成为不可避免的对分带宽瓶颈**；且树状路径延迟高于 2D Mesh/Torus 上的直连路由，无法适配现代片上网络（NoC）拓扑。

<div class="callout" markdown="1">
**核心架构洞察：为什么目录协议能绕开 $O(P^2)$ 墙？**
监听协议把“谁持有该行？”这一状态**隐式分散**在所有私有缓存里，因此每次缺失只能用广播把全网问一遍（代价 $O(P)$）。目录协议把这一状态**显式集中索引**在由物理地址唯一确定的**宿主节点（Home Node）**中：查询目录只需 **1 次点对点消息（$O(1)$）**，后续仅向**真实共享者集合 $S$** 发送点对点消息（代价 $O(|S|)$）。只要真实并行负载满足 $|S| \ll P$，全系统一致性开销就从 $O(P^2)$ 降至 $O(P \cdot |S|)$。
</div>

---

## 二、分布式目录架构与交互式一致性状态机

### 2.1 物理地址交错映射与分布式宿主节点

为了避免集中式目录成为单点热点，cc-NUMA 与片上 Mesh 架构均采用**地址交错（Address Interleaving）**将目录与物理内存共同分布到所有节点（或片上 LLC Slice）上：

```text
物理地址（Physical Address, 64-bit）典型切分示例：
┌──────────────────────────┬──────────────────┬──────────────────┬────────────┐
│       Memory Tag /       │  Home Node ID    │  Local Line Idx  │ Byte Offset│
│      Upper Address       │   (log2 P bits)  │ (Directory Index)│  (6 bits)  │
└──────────────────────────┴──────────────────┴──────────────────┴────────────┘
                                    │                   │
                                    ▼                   ▼
                         静态路由至唯一 Home Node   直接索引本地 DRAM/SRAM
                         (无须查表，无须广播)       中对应的 Directory Entry
```

每条基础全位向量目录表项的结构极其简洁：

```text
Directory Entry for Cache Line X (位于 Home Node):
┌───────┬────┬────┬────┬─────┬──────┐
│ Dirty │ P0 │ P1 │ P2 │ ... │ P_{P-1} │
│ (1 b) │(1b)│(1b)│(1b)│     │  (1b)   │
└───────┴────┴────┴────┴─────┴──────┘
  │        └─────────── P 个 Presence Bits（存在位向量）──────────┘
  └─ Dirty=0: 主存数据最新，Presence=1 的节点均处于 Shared (S) 状态
     Dirty=1: 恰好有且仅有 1 个 Presence 位为 1，指向唯一 Modified (M) 拥有者
```

### 2.2 交互式缓存一致性状态机演练

通过下方交互式组件，动态追踪多核读写、共享降级与写失效（Invalidation）过程中的缓存状态迁移；观察在目录视角下，宿主节点如何充当单一串行化点（Serialization Point）来替代共享总线：

<div data-widget="cmu418-coherence-fsm"></div>

### 2.3 写缺失的显式失效与 Ack 收集机制（Write Atomicity）

在总线监听协议中，所有核心按同一全局顺序“同时”看到 `BusRdX` 广播，写操作在赢得总线仲裁的瞬间即完成串行化。但在**无序点对点互连网络（如 2D Mesh）**上，不同路径的网络延迟差异极大，目录协议必须引入**显式失效确认（Explicit Invalidation Ack Collection）**：

1. $P_0$ 向宿主 $P_1$ 发送 `Write Miss`（即 `GetM`）；
2. $P_1$ 查表发现当前共享者为 $\{P_1, P_2\}$（共 $S=2$ 个），立即更新目录为 `Dirty=1, Presence={P0}`（原子完成本次写的串行化顺序占位），向 $P_0$ 返回数据与共享者列表（或由宿主直接代发失效消息，并告知 $P_0$ 需等待的 `AckCount = 2`）；
3. 失效消息（`Inv`）点对点发送至 $P_1$ 和 $P_2$；
4. $P_1$、$P_2$ 将本地缓存行置为 `Invalid` 后，各自向 $P_0$ 回复 `Inv-Ack`；
5. $P_0$ 的 MSHR（Miss Status Holding Register）将待收确认计数器逐次减 1，**必须严格等到 `AckCount == 0`**，才允许将待写入的新值提交到缓存行并对外响应其他核心的探针。

**如果不等 Ack 就提前提交写入会怎样？** 假如 $P_0$ 写入新值 `x = 1` 并紧接着向另一变量设置标志 `flag = 1`，而 $P_2$ 在收到 `Inv(x)` 之前就先读到了 `flag == 1`，随后读取本地尚未失效的旧副本 `x == 0`，这将直接破坏**缓存一致性（Coherence）与顺序一致性（SC）基础语义**！

### 2.4 实证基础：为什么真实并行负载中 $|S| \ll P$？

目录协议在写操作时仍需通知全部共享者，其工程可行性完全建立在真实并行程序的访存分布特征之上。下图展示了 64 核系统上 Ocean、LU 和 Barnes-Hut 三个经典负载在写操作发生瞬间的共享者数量直方图：

![64 核系统中 Ocean、LU 与 Barnes-Hut 基准测试的写时共享者数量分布直方图：Ocean 中 80.98% 仅 1 个共享者、15.06% 为 2 个；LU 中 91.22% 为 1 个共享者；Barnes-Hut 同样高度左偏集中在 1 至 4 个共享者区间](/assets/images/11_directorycoherence_s20.png)

从微观访存模式分析，五类共享数据决定了该左偏分布：

| 数据对象类型 | 典型例子 | 共享者规模 | 写失效频率 | 对目录协议的性能影响 |
| :--- | :--- | :---: | :---: | :--- |
| **几乎只读（Mostly-Read）** | Barnes-Hut 树根节点、全局只读表 | 很大（近 $P$） | 极低 | 几乎无影响（分摊至忽略不计） |
| **迁移型（Migratory）** | 临界区保护的共享结构体 | 极小（通常 1） | 中高 | 极佳：每次仅 1 次点对点传递 |
| **高频读写对象** | 共享任务队列头尾指针 | 很小 | 高 | 良好：两次失效间隔过短，读者来不及堆积 |
| **低竞争锁** | 细粒度哈希桶锁 | 很小 | 低 | 无性能瓶颈 |
| **高竞争锁** | 粗粒度全局 Test-and-Set 锁 | 很大 | 高 | **挑战场景**：需用队列锁（MCS）避免集中自旋 |

---

## 三、核心协议时序深析：5-Msg 基础协议 vs 4-Hop vs 3-Hop

脏缓存行读缺失（Read Miss to Dirty Line）是目录协议中最考验延迟与流量设计的典型事务。下面设请求者为 **$P_0$（Requestor）**，蓝色行的宿主节点为 **$P_1$（Home）**，当前脏副本持有者为 **$P_2$（Owner）**。

![CMU 课件原图：基础 5 消息目录协议下的脏行读缺失流程（P0 → P1 → P0 → P2 → P0 & P1 并行写回），总计 5 次网络事务，关键路径 4 跳](/assets/images/11_directorycoherence_s14.png)

### 3.1 三种协议的精确 ASCII 时序对比

#### 方案 A：基础严格请求-响应协议（5 Messages，4-Hop 关键路径）

```text
  Requestor (P0)            Home (P1)                Owner (P2)
        │                       │                        │
        │── 1. ReadMiss(addr) ─▶│ (查表: Dirty=1, Own=P2)│
        │                       │                        │
        │◀── 2. Resp(Owner=P2) ─│                        │
        │                       │                        │
        │───────────── 3. ReadReq(addr) ────────────────▶│ (M → S)
        │                       │                        │
        │◀──────────── 4. DataResp(data) ────────────────┤ [关键路径结束: 4 Hops]
        │                       │◀─ 5. WB(data+DirUpd) ──┤ (4与5并行发送)
        │                       │ (Dirty=0, Pres={P0,P2})│
```

#### 方案 B：干预转发（Intervention Forwarding，4 Messages，4-Hop 关键路径）

```text
  Requestor (P0)            Home (P1)                Owner (P2)
        │                       │                        │
        │── 1. ReadMiss(addr) ─▶│ (查表: Dirty=1, Own=P2)│
        │                       │── 2. IntervRead(addr)─▶│ (M → S)
        │                       │                        │
        │                       │◀─ 3. WB(data+DirUpd) ──│
        │                       │ (Dirty=0, Pres={P0,P2})│
        │◀─── 4. DataResp ──────│                        │ [关键路径结束: 4 Hops]
```

#### 方案 C：请求转发（Request Forwarding，4 Messages，3-Hop 关键路径）

```text
  Requestor (P0)            Home (P1)                Owner (P2)
        │                       │                        │
        │── 1. ReadMiss(addr) ─▶│ (查表: Dirty=1, Own=P2)│
        │                       │ (置瞬态/更新预期状态)  │
        │                       │── 2. FwdRead(addr,P0)─▶│ (M → S)
        │                       │                        │
        │◀──────────── 3. DataResp(data) ────────────────┤ [关键路径结束: 3 Hops!]
        │                       │◀─ 4. Data+HomeAck ─────┤ (3与4并行发送!)
        │                       │ (写回DRAM, Dirty=0,    │
        │                       │  Pres={P0,P2})         │
```

### 3.2 流量与延迟量化对比

| 指标 | 基础协议（5-Msg） | 干预转发（4-Hop） | 请求转发（3-Hop） |
| :--- | :---: | :---: | :---: |
| **总网络消息数** | 5 | **4** | **4** |
| **关键路径跳数（延迟）** | 4 Hops | 4 Hops | **3 Hops（降低 25% 远程延迟）** |
| **大数据包（64B Data）传输次数** | 2 次（$P_2 \to P_0$, $P_2 \to P_1$） | 2 次（$P_2 \to P_1$, $P_1 \to P_0$） | 2 次（$P_2 \to P_0$, $P_2 \to P_1$） |
| **宿主节点序列化复杂度** | 低 | 中（宿主居中协调） | **高（非纯请求/响应，存在三角竞态）** |

> **工程延伸（MOESI 的 `O` 状态进一步省去一次 Data 写回）**：在支持 Owned (`O`) 状态的 3-Hop 协议中，$P_2$ 从 `M` 降级为 `O` 而非 `S`，无需将 64B 数据写回宿主 DRAM，只需向宿主发送极短的控制包 `HomeAck`（告知已转发并更新共享者列表），把大数据包传输从 2 次再压缩至 1 次！

### 3.3 深度工程剖析：3-Hop 目录协议中的致命硬件竞态与死锁

真实芯片验证中，3-Hop 协议之所以比总线监听复杂一个数量级，源于以下三大硬件竞态（Race Conditions）：

#### 竞态 1：脏行淘汰写回（Writeback in Flight）与转发请求（Forwarded Request）撞车

设想如下精确交错时序：

```text
  Requestor (P0)            Home (P1)                Owner (P2)
        │                       │                        │
        │── ReadMiss(X) ───────▶│                        │◀── P2 因容量缺失决定
        │                       │◀─── PutM / WB(X,data) ─┤    淘汰脏行 X，发出写回
        │                       │  ╳ (两条消息在网中擦肩!) │    (P2 进入瞬态 MI^A)
        │                       │── FwdRead(X, P0) ─────▶│
        │                       │                        │ ⚠ P2 收到 FwdRead 时
        │                       │                        │   早已准备放弃 X！
```

- **错误设计后果**：如果 $P_2$ 在发出 `PutM` 时直接把缓存行悄悄清空（Silent Eviction），随后收到 `FwdRead(X, P0)` 时发现本地已无数据，就会导致请求永远挂起或返回全 0 垃圾数据！
- **正确硬件解法（Transient State `MI^A`）**：
  1. 脏行淘汰**绝不允许静默丢弃（Never Silent Eviction for M-state）**！$P_2$ 发起写回时进入瞬态 **`MI^A`**（Modified-to-Invalid awaiting Home Ack），**保留缓存行数据在 Writeback Buffer 中**，直到收到宿主的 `WB-Ack` 才真正释放。
  2. 若 $P_2$ 处于 `MI^A` 时收到了宿主发来的 `FwdRead(X, P0)`，说明宿主的转发先于宿主的写回收包，于是 $P_2$ 直接从 Writeback Buffer 将数据发给 $P_0$（满足 $P_0$ 请求），并把本地状态改为等待完成；与此同时，宿主收到随后到达的 `PutM` 数据后识别出这是针对已转发行的写回，更新主存并结束瞬态（若为写请求转发 `FwdGetM`，则宿主丢弃滞后的 `PutM` 数据并给 $P_2$ 发 `WB-Ack`）。
  3. 另一种经典解法（如 SGI Origin 2000）是宿主在收到 `ReadMiss` 时将该行锁入 Busy 瞬态，或 $P_2$ 回复 `NACK` 让 $P_0$ 重试（但 `NACK` 存在活锁风险，现代设计更倾向基于瞬态缓冲的无重试协议）。

#### 竞态 2：共享行静默淘汰（Silent S-Eviction）与失效消息撞车

如果 $P_2$ 仅处于 **Shared (`S`)** 干净态，大多数系统为了节省带宽允许**静默淘汰（Silent Eviction）**——即 $P_2$ 悄悄丢弃干净行而不通知宿主。此时宿主目录中 $P_2$ 的存在位仍为 `1`。之后当 $P_0$ 发起写缺失时，$P_2$ 会收到一条针对已淘汰行的 `Invalidate` 消息。这是否会出错？**不会！** $P_2$ 查表发现本地已无该行（处于 `I` 态），只需立刻回复一条 `Inv-Ack` 即可，保证 $P_0$ 的 `AckCount` 正常归零。代价值得权衡：偶发的多余失效包换取了免除所有干净淘汰通知的巨大带宽收益。

#### 竞态 3：非纯请求/响应引发的协议级死锁（Protocol Deadlock）

正如 Slide 41 所警示，3-Hop 请求转发打破了严格的 Request-Response 配对。在片上网络（NoC）中，如果所有消息共享同一物理缓冲区队列：
- 节点 A 的接收队列被大量 `ReadMiss` 请求填满，导致无法继续弹出新消息；
- 节点 A 欲完成当前阻塞的请求，必须先向节点 B 发送 `FwdRead`，再等待节点 B 返回 `DataResp`；
- 但节点 B 的 `DataResp` 被堵在同一个网络队列后面无法进入节点 A——形成**获取死锁（Fetch Deadlock）**！
- **标准硬件解法**：在片上网络中划分至少 **3 个独立的虚网络（Virtual Networks, VNs）**，按消息依赖拓扑严格分层：**VN0 = Request（请求）**、**VN1 = Forward/Invalidate（转发/失效）**、**VN2 = Response/Ack（响应/确认，保证最高消费优先级且永不产生新依赖消息）**。我们将在 Lecture 15 互连网络中深入剖析虚拟通道的硬件实现。

---

## 四、目录存储开销数学推导与四大优化方案全景对比

本节严格推导目录存储占主存容量的比例，揭示为什么全位向量目录在大规模系统上不可行，并量化对比四种主流压缩架构。

### 4.1 全位向量（Full Bit-Vector）存储开销严格推导

设系统参数如下：
- 处理器/节点总数：$P$
- 主存总容量：$C_{\text{mem}}$（单位：字节）
- 缓存行大小：$B$ 字节（现代主流 $B = 64\text{ B} = 512\text{ bits}$）
- 主存总缓存行数：$M = \dfrac{C_{\text{mem}}}{B}$

在全位向量目录中，每条内存缓存行需要 $P$ 个存在位和 $1$ 个脏位（部分 MESI/MOESI 实现需要 $2$–$3$ 个状态位，此处按课件基础模型取 $P$ 存在位为主导项，精确值为 $P+1$ bits）：

$$\text{Directory Size}_{\text{full}} = M \times (P + 1)\text{ bits} \approx M \times P\text{ bits}$$

因此，目录存储空间与物理主存容量的比值（**Storage Overhead Ratio**）为：

$$\text{Overhead Ratio}_{\text{full}} = \frac{M \times (P + 1)}{M \times (B \times 8)} = \frac{P + 1}{8B} \approx \frac{P}{64 \times 8} = \frac{P}{512}$$

代入典型核数 $P$（假设单机总主存 $C_{\text{mem}} = 1\text{ TB}$，$B = 64\text{ B}$）：

- $P = 64$：$\dfrac{64}{512} = 12.5\%$（目录需 $128\text{ GB}$！）
- $P = 256$：$\dfrac{256}{512} = 50\%$（目录需 $512\text{ GB}$！）
- **$P = 512$：$\dfrac{512}{512} = 100\%$（目录容量与全部 DRAM 主存完全等大，高达 $1\text{ TB}$！）**
- **$P = 1024$：$\dfrac{1024}{512} = 200\%$（目录容量是全部 DRAM 主存的两倍，高达 $2\text{ TB}$！）**

<div class="callout" markdown="1">
**关键公式记忆点**：对于 64 字节缓存行（512 bits），全位向量目录的相对开销精确等于 $\dfrac{P}{512}$。这意味着 **每增加 512 个目录追踪实体，光目录元数据就会吞噬掉额外 100% 的主存容量**！这就是为什么全位向量只能用于缩减了节点数 $P$（例如集群化分组为 8–16 个 Socket）的场景，绝不可能直接对 1024 个核按全内存展开。
</div>

### 4.2 有限指针方案（Limited Pointer Schemes：缩减 $P$ 维度）

利用第 2.4 节“绝大多数行同时共享者很少”的规律，每条目录表项仅保留 $i$ 个指向节点 ID 的指针（每个指针宽 $\lceil \log_2 P \rceil$ bits）加上少量标志位 $f$（如有效位、脏位、溢出位）：

$$\text{Entry Width}_{\text{Dir}_i} = i \cdot \lceil \log_2 P \rceil + f\text{ bits}, \qquad \text{Overhead Ratio}_{\text{Dir}_i} = \frac{i \cdot \lceil \log_2 P \rceil + f}{512}$$

以 $P = 1024$（$\log_2 1024 = 10\text{ bits/ptr}$）、$i = 4$ 个指针、$f = 2$ 状态位为例：
- 每行目录宽仅 $4 \times 10 + 2 = 42\text{ bits}$；
- 存储开销从全位向量的 **$200\%$ 骤降至 $\dfrac{42}{512} \approx 8.2\%$**，压缩超过 **24 倍**！

#### 三种溢出回退机制深度对比

| 溢出策略 | 记法 | 硬件机制与比特复用方式 | 优点 | 缺陷与病态工况 |
| :--- | :---: | :--- | :--- | :--- |
| **广播回退** | $\text{Dir}_i\text{B}$ | 设 1 bit 溢出标志；写时全网广播失效 | 读共享不受限，硬件逻辑最简单 | 要求底层互连支持广播，且全网广播消耗大量带宽 |
| **淘汰替换（无广播）** | $\text{Dir}_i\text{NB}$ | 拒绝第 $i+1$ 个共享者共存，强行向一个旧共享者发 `Inv` 并顶替其槽位 | **彻底不依赖广播**，适用任意 NoC 拓扑 | 若某高频只读变量（如 Barnes-Hut 根节点）被 $>i$ 个核并发读取，将触发**灾难性乒乓抖动（Thrashing）** |
| **粗粒度位向量回退** | $\text{Dir}_i\text{CV}$ | 溢出时将同一块 $W = i \lceil \log_2 P \rceil$ bits 区域切换为粗位向量，每 1 bit 代表 $K = \lceil P / W \rceil$ 个节点 | 无需广播、不驱逐读共享者、**零额外存储开销** | 写时存在假阳性（过度失效同组内未缓存该行的节点）；需额外 1 bit 标记当前处于指针模式还是粗向量模式 |

以 $P = 1024$、$i = 4$ 的 $\text{Dir}_4\text{CV}$ 为例：
指针区域总宽 $W = 4 \times 10 = 40\text{ bits}$。溢出切换至粗位向量模式时，每个比特负责管理 $K = \lceil 1024 / 40 \rceil = 26$ 个节点。虽然写操作时每个置位比特会多发约 25 条多余失效包，但远优于全网 1024 节点的广播风暴，也避免了 $\text{Dir}_4\text{NB}$ 的只读抖动。

### 4.3 链表式稀疏目录（Chained / Linked-List Sparse Directory：缩减 $M$ 维度）

主存容量通常比各级缓存之和庞大 3 个数量级（如 1 GB DRAM vs 1 MB Cache $\Rightarrow 99.9\%$ 目录项为空）。链表式稀疏目录将共享列表从 DRAM 转移到缓存 SRAM 中：

```text
  Home Node DRAM 目录（每行仅 1 个头指针）
  ┌──────────┬──────────┐
  │ Line X   │ Head=P0  │──────────────────────────────────┐
  └──────────┴──────────┘                                  ▼
                                             ┌───────────────────────────┐
                                             │ Node 0 Cache (Head/最新)   │
                                             │ prev=Home | Data | next=P1│
                                             └─────────────┬─────────────┘
                                                           │  ▲
                                                           ▼  │
                                             ┌───────────────────────────┐
                                             │ Node 1 Cache              │
                                             │ prev=P0   | Data | next=P2│
                                             └─────────────┬─────────────┘
                                                           │  ▲
                                                           ▼  │
                                             ┌───────────────────────────┐
                                             │ Node 2 Cache (Tail)       │
                                             │ prev=P1   | Data | next=∅ │
                                             └───────────────────────────┘
```

设每节点私有缓存总行数为 $C_{\text{lines}}$（总缓存行数 $P \cdot C_{\text{lines}}$），则总目录存储开销拆分为两部分：

$$\text{DRAM 目录开销} = M \cdot \lceil \log_2 P \rceil\text{ bits} \quad \left(\text{相对 DRAM 占比 } \frac{\lceil \log_2 P \rceil}{512}\right)$$

$$\text{SRAM 指针开销} = P \cdot C_{\text{lines}} \cdot 2 \lceil \log_2 P \rceil\text{ bits} \quad (\text{仅与总缓存容量成正比})$$

以 $P = 1024$ 为例：主存侧目录开销骤降至 $\dfrac{10}{512} \approx \mathbf{1.95\%}$！
**致命代价在于写失效延迟**：当有 $S$ 个共享者时，全位向量可**并行**向 $S$ 个节点发出失效（写失效关键路径为 **$O(1)$ 跳**）；而链表式目录必须沿指针链**串行**逐跳传递失效（写失效关键路径为 **$O(S)$ 跳**），且节点缓存淘汰时的并发双向链表摘除极易产生死锁与竞态。

### 4.4 基于标签的稀疏目录 / 目录缓存（Tag-Based Sparse Directory / Snoop Filter）

现代多核 CPU 与服务器（如 Slide 42 的 Intel Xeon / Core Ultra）更广泛采用**基于标签的稀疏目录（Sparse Directory / Snoop Filter）**——彻底摆脱对主存总行数 $M$ 的依赖！

**核心思想**：既然任意时刻全系统最多只有 $P \cdot C_{\text{lines}}$ 条缓存行驻留在所有私有缓存中，那么目录本身完全可以设计成一个**组相联的片上 SRAM 缓存（Directory Cache / Snoop Filter）**，其表项总数仅为全系统私有缓存总行数的 $\alpha$ 倍（称为过配置系数 Over-provisioning Factor，典型取 $\alpha = 1.5 \sim 2.0$，用于缓解组相联冲突）：

$$\text{Total Entries}_{\text{SF}} = \alpha \cdot P \cdot C_{\text{lines}}$$

$$\text{Total Size}_{\text{SF}} = \alpha \cdot P \cdot C_{\text{lines}} \cdot \left(\text{TagBits} + P_{\text{vec}} + \text{StateBits}\right)$$

- **空间解耦奇迹**：无论机器插了 64 GB 还是 **4 TB 的 DRAM**，片上 Snoop Filter 的大小**完全独立于主存容量 $M$**！
- **容量/冲突淘汰处理（Back-Invalidation）**：若 Snoop Filter 某一组已满、需要为新进入私有缓存的行腾出目录槽位，硬件必须向被选中牺牲目录项记录的所有共享者发送**反向失效（Back-Invalidation）**，强制将其从私有 L1/L2 中逐出（若为脏行则强制写回），从而维持“私有缓存行集合 $\subseteq$ Snoop Filter 追踪集合”的严格包容性不变量。提高过配置系数 $\alpha$（如 2x）与组相联度（如 16-way）可大幅降低反向失效频率。

### 4.5 四大目录表示法终极对比表（$P = 1024$，$B = 64\text{ B}$，每核 1 MB L2，1 GB/核 DRAM）

| 方案 | 空间复杂度 | $P=1024$ 时相对 DRAM 占比 | 写失效延迟（$S$ 个共享者） | 主要工程权衡 |
| :--- | :---: | :---: | :---: | :--- |
| **全位向量（Full Bit-Vector）** | $O(M \cdot P)$ | **200%**（不可行） | **$O(1)$ 并行** | 延迟最优、逻辑最简，但内存爆炸 |
| **有限指针（$\text{Dir}_4\text{CV}$）** | $O(M \cdot i\log P)$ | **~8.2%** | **$O(1)$ 并行** | 极佳性价比；溢出时粗向量产生少量冗余失效 |
| **链表式稀疏目录（Chained）** | $O(M\log P + C_{\text{tot}}\log P)$ | **~1.95%** + 少量 SRAM | **$O(S)$ 串行** | 存储极省，但写延迟随 $S$ 线性恶化且淘汰竞态复杂 |
| **片上 Snoop Filter（$\alpha=2$）** | $O(\alpha \cdot C_{\text{tot}} \cdot (\text{Tag}+P))$ | **0% DRAM**（纯片上 SRAM，约占总缓存的 4%–8% 面积） | **$O(1)$ 并行** | **现代工业主流**：与 TB 级 DRAM 彻底解耦，仅存在极低概率冲突反向失效 |

---

## 五、工业界实战解剖：Intel 单片与多路目录架构演进

理论上的目录架构如何映射到真实商用硅片？课件第 42、44、45 页清晰勾勒了 Intel 处理器从四核 Ring 到现代百核 Mesh/UPI 的两代演进路径。

### 5.1 从 Core i7 包容性 L3 目录到 Xeon Mesh / Core Ultra 独立 Snoop Filter

![现代 Intel Xeon 与 Core Ultra 的两级片上目录缓存（Snoop Filter）层次：L2 过滤 L0/L1，Xeon 通过 NoC Mesh 与跨插槽 UPI 互联，Core Ultra 通过 NoC Ring 连接 P-core、E-core 簇及 GPU/NPU Tiles](/assets/images/11_directorycoherence_s42.png)

1. **早期 Core i7（Slide 44：包容性 L3 兼任目录）**：
   - 4 个核心通过环形互连（Ring）共享按核分体的包容性 L3（Inclusive LLC）。
   - 因为 L3 严格包含所有 L2 的副本，只需在每个 L3 缓存行的 Tag 元数据旁增加 **4 bits（Core Valid Bits）**，就能零新增查表结构地实现 $P=4$、$M=\text{L3 行数}$ 的片上稀疏目录！
2. **现代 Xeon Mesh 与 Core Ultra（Slide 42：非包容性 L3 + 独立分布式 Snoop Filter）**：
   - 随着单核私有 L2 膨胀至 2 MB 以上（如 Xeon Emerald Rapids / Granite Rapids），若继续维持 L3 对 L2 的严格包容性，大量 L3 容量将被重复备份 L2 数据浪费。
   - 因此现代 Xeon 将 L3 改为**非包容性（Non-Inclusive Victim Cache）**，并在每个 Mesh Tile（CHA, Caching and Home Agent）旁独立部署一块专用的**分布式目录缓存（Snoop Filter）**，专门追踪全片私有 L2 中的缓存行；而在核心内部由 L2 充当 L0/L1 的第一级过滤，构成完整的两级目录过滤体系。

### 5.2 多路服务器系统：片上 L3 目录 + 跨路 Home Agent 16 KB 目录缓存 + DRAM 内存目录

![多路 Intel 服务器的双层目录一致性架构：每颗插槽内通过 L3 目录抑制核间流量，跨 QPI 链路通过宿主代理（Home Agent）内的 16 KB 目录缓存加速访问存储在 DRAM 中的跨插槽内存目录](/assets/images/11_directorycoherence_s45.png)

观察上图中的多路协同工作流：
- **第一层（片内）**：由共享 L3 目录负责追踪本插槽 4 个核心的 L2 副本，将绝大多数核间共享流量吸收在片内。
- **第二层（跨插槽 / Socket-to-Socket）**：面向跨 QPI/UPI 插槽的一致性，系统只需按**插槽（Socket）**粒度而非单个核心粒度进行追踪（例如 4 路服务器每行只需极少的 Socket 存在位，甚至常直接借用 DRAM 物理条上的 **ECC 冗余位（Unused ECC Bits）**来“免费”存放跨路内存目录，实现接近 0 额外 DRAM 容量开销！）。
- **加速目录查询**：由于每次访问 DRAM 读目录延迟高达 ~60 ns，Intel 在内存控制器前的 **Home Agent** 中集成了高速 **16 KB 目录缓存（Dir Cache）**，缓存最热内存行的跨路目录状态，避免为了查目录而触发额外的 DRAM 读事务。

<div class="callout" markdown="1">
**系统工程终极法则：层次化 + 稀疏化 + 常见情况优化**
没有任何单一的教科书目录方案能通吃从 L1 到多路 TB 级服务器的全栈。现代高端处理器同时叠加了本讲的全部核心思想：**核心簇层次化分组**（L2 过滤 L1、Socket 过滤 Core）$\times$ **片上 Snoop Filter 稀疏化**（解耦 TB 级主存）$\times$ **3-Hop 请求转发**（压低远程脏行延迟）$\times$ **Home Agent 目录缓存**（掩盖 DRAM 目录访问延迟）。
</div>

---

## 六、深度演练与自测精解

以下三道演练题覆盖协议时序与竞态追踪、大规模存储开销精确计算以及写失效风暴分析，建议先独立推演再展开参考解答。

{% details 深度演练 1：3-Hop 协议事务追踪与“脏行写回 vs 转发请求”竞态排错 %}

**题目场景**：
考虑一个采用 **3-Hop 请求转发**的 MESI 分布式目录系统。缓存行 `X` 的宿主节点为 $H$，初始状态为：`X` 以 Modified (`M`) 状态驻留在拥有者节点 $O$ 的缓存中（值 `X = 42`），宿主 $H$ 的主存中是旧值 `X = 0`，目录表项为 `Dirty = 1, Presence = {O}`。

1. **正常 3-Hop 路径**：若请求节点 $R$ 对 `X` 发起读缺失（`GetS`），请列出完整消息序列、每一步目录与各缓存的状态变化，并说明关键路径上有几跳、总消息数是多少。
2. **竞态场景分析**：如果在 $R$ 向 $H$ 发出 `GetS(X)` 的同时，节点 $O$ 因缓存容量冲突恰好决定淘汰脏行 `X` 并向 $H$ 发出 `PutM(X, data=42)`，两条消息在互连网络中擦肩而过（`GetS` 先到达 $H$，于是 $H$ 将 `FwdGetS(X, R)` 转发给 $O$；随后 `PutM` 才到达 $H$）。
   - 如果 $O$ 采用静默释放缓存行数据的方式处理 `PutM`，会发生什么错误？
   - 请利用瞬态状态说明硬件应如何正确处理这一交错竞态，确保 $R$ 拿到正确值 `42` 且最终系统状态完全一致？

---

**参考解答**：

1. **正常 3-Hop 读缺失流程（4 条消息，3 跳关键路径）**：
   - **Hop 1**：$R \to H$ 发送 `GetS(X)`（$R$ 进入瞬态 `IS^D`，等待数据）。
   - **Hop 2**：$H$ 查表见 `Dirty=1, Presence={O}`，将目录置入待确认瞬态（或记录转发状态），向 $O$ 发送 `FwdGetS(X, requestor=R)`。
   - **Hop 3（并行发送两条消息）**：
     - $O$ 收到 `FwdGetS` 后，将本地状态由 `M` 降级为 `S`，同时：
       - **消息 3a（在关键路径上）**：$O \to R$ 发送 `Data(X=42)`。$R$ 收到后将数据装入缓存，状态由 `IS^D` 转为 `S`，**读缺失完成（关键路径共 3 跳）**。
       - **消息 3b（不在关键路径上）**：$O \to H$ 发送 `WB_Data(X=42)`（数据写回与目录修订）。$H$ 收到后将 `42` 写入主存，清除 `Dirty=0`，并将目录更新为 `Presence={O, R}`。

2. **脏行淘汰写回与转发请求竞态解析**：
   - **静默释放导致的致命错误**：若 $O$ 发出 `PutM` 后立刻丢弃本地数据并置为 `I`，当 `FwdGetS(X, R)` 抵达 $O$ 时，$O$ 无法提供 `42`；若丢弃转发请求，$R$ 将永久死等（Hung/Deadlock）；若直接返回空数据则导致静默数据损坏（Silent Data Corruption）。
   - **基于瞬态 `MI^A` 的正确硬件处理流程**：
     1. $O$ 决定淘汰 `X` 时，将 `X=42` 移入写回缓冲（Writeback Buffer），发出 `PutM(X, 42)`，并将本地状态由 `M` 转为瞬态 **`MI^A`**（等待宿主写回确认 `PutAck`）。
     2. 在收到 `PutAck` 前，$O$ 收到了宿主的 `FwdGetS(X, R)`。$O$ 立即识别出这是一个在途竞态：从 Writeback Buffer 中取出 `42` 直接发送 `Data(X=42)` 给 $R$（同时也可发送 `WB_Data` 或依赖在途 `PutM`），随后状态转为 **`II^A`**（已交出数据，仅等宿主回执销毁表项）。
     3. $R$ 顺利收到 `Data(X=42)`，进入 `S` 态，在 **3 跳内完成读取**，完全未感知到竞态发生！
     4. 宿主 $H$ 随后收到来自 $O$ 的 `PutM(X, 42)`：由于 $H$ 知道自己刚才已将 `X` 转发给了 $R$，于是 $H$ 将 `42` 写入 DRAM，清除 `Dirty=0`，并将目录存在位设为 **`Presence = {R}`**（注意：不包含已淘汰的 $O$！），同时向 $O$ 回复 `PutAck`。
     5. $O$ 收到 `PutAck` 后从 `II^A` 释放写回缓冲，彻底转为 `I` 态。
     - **最终全局状态验证**：主存 `X=42`（Clean），目录 `Dirty=0, Presence={R}`，$R$ 为 `S`（`42`），$O$ 为 `I`。完美满足 SWMR 与数据值不变量！

{% enddetails %}

{% details 深度演练 2：大规模 cc-NUMA 系统五种目录架构的精确存储开销计算 %}

**题目条件**：
某大规模 cc-NUMA 机器共有 $P = 512$ 个处理器核心，每核心配备本地物理内存 $2\text{ GB}$（全系统总 DRAM $C_{\text{mem}} = 1024\text{ GB} = 1\text{ TB}$），每核心拥有私有 L2 缓存 $1\text{ MB}$，系统统一缓存行大小 $B = 64\text{ B}$。假定全系统共有 $M = \frac{1\text{ TB}}{64\text{ B}} = 2^{34}$ 条内存缓存行。

请分别精确计算以下 5 种目录架构的**总存储容量（GB 或 MB）**及其**相对总 DRAM 的容量开销百分比**：
1. 原始全位向量目录（每行 $P$ 位存在位 + 1 位脏位）。
2. 簇分组层次目录：每 8 个核心组成一个片内监听节点（目录节点数缩减为 $P' = 512 / 8 = 64$），每行 $P'$ 位存在位 + 1 位脏位。
3. 有限指针粗向量目录 $\text{Dir}_4\text{CV}$：每行 4 个核心指针 + 2 位状态/模式标志位。溢出切换至粗位向量模式时，每个比特管理多少个核心？
4. 链表式稀疏目录（SCI 风格）：计算主存侧目录大小与全部核心缓存 SRAM 内双向指针的总大小。
5. 片上基于标签的 Snoop Filter（过配置系数 $\alpha = 2$，每条目录项含 32-bit Tag + 64-bit 簇存在位向量 + 2-bit 状态位，按 8 核一簇即 $P'=64$ 追踪）。

---

**参考解答**：

先明确基础常量：$M = 2^{34}$ 行，总 DRAM $= 1024\text{ GB} = 2^{40}\text{ B}$，单个核心指针宽 $\lceil \log_2 512 \rceil = 9\text{ bits}$，全系统私有 L2 总行数 $C_{\text{tot}} = 512 \times \frac{1\text{ MB}}{64\text{ B}} = 512 \times 2^{14} = 2^{23}$ 行（总 L2 容量 $512\text{ MB}$）。

1. **原始全位向量目录**：
   - 每行位宽：$512 + 1 = 513\text{ bits}$。
   - 相对 DRAM 比例：$\dfrac{513}{64 \times 8} = \dfrac{513}{512} \approx \mathbf{100.2\%}$。
   - 总容量：$1024\text{ GB} \times \dfrac{513}{512} = \mathbf{1026\text{ GB}}$（超过整机主存！）。

2. **8 核一簇层次化全位向量（$P' = 64$）**：
   - 每行位宽：$64 + 1 = 65\text{ bits}$。
   - 相对 DRAM 比例：$\dfrac{65}{512} \approx \mathbf{12.7\%}$。
   - 总容量：$1024\text{ GB} \times \dfrac{65}{512} = \mathbf{130\text{ GB}}$（开销直降 8 倍，仍较可观）。

3. **有限指针粗向量目录 $\text{Dir}_4\text{CV}$**：
   - 指针区宽度：$W = 4 \times 9 = 36\text{ bits}$，加上 2 位标志位共 $38\text{ bits/line}$。
   - 相对 DRAM 比例：$\dfrac{38}{512} \approx \mathbf{7.42\%}$。
   - 总容量：$1024\text{ GB} \times \dfrac{38}{512} = \mathbf{76\text{ GB}}$。
   - **粗向量粒度 $K$**：溢出后将 $36\text{ bits}$ 指针区复用为粗位向量，每 1 bit 代表 $K = \left\lceil \dfrac{512}{36} \right\rceil = \mathbf{15}$ 个核心（其中 32 个比特管 15 核，剩余比特管余下核心；工程上常取 32 bits 规整分组，每 bit 管 $512 / 32 = 16$ 核）。

4. **链表式稀疏目录（Chained Sparse Directory）**：
   - **主存侧（DRAM）**：每行仅存 1 个 9-bit 头指针（+ 1 bit 有效/脏状态 $\approx 10\text{ bits}$），比例为 $\dfrac{10}{512} \approx \mathbf{1.95\%}$，总计 **$20\text{ GB}$ DRAM**。
   - **缓存侧（SRAM）**：全部 $2^{23}$ 条 L2 缓存行各存 `prev` 和 `next` 两个 9-bit 指针，共 $2^{23} \times 18\text{ bits} = 2^{20} \times 18\text{ B} = \mathbf{18\text{ MB}}$ SRAM（仅占总 L2 容量的 $3.5\%$）。

5. **片上 Snoop Filter（$\alpha = 2$，$P' = 64$）**：
   - 目录总表项数：$\alpha \cdot C_{\text{tot}} = 2 \times 2^{23} = 2^{24}$ 项。
   - 每表项位宽：$32 + 64 + 2 = 98\text{ bits} = 12.25\text{ B}$。
   - 总片上 SRAM 容量：$2^{24} \times 12.25\text{ B} = \mathbf{196\text{ MB}}$（平均每颗 8 核簇芯片仅需 $196 / 64 \approx \mathbf{3.06\text{ MB}}$ 片上 Snoop Filter SRAM），**DRAM 目录占用为 $0\text{ GB}$（$0\%$）**！即使该机器主存升级到 $16\text{ TB}$，Snoop Filter 仅需略微增加 4 bits Tag（总增 $8\text{ MB}$ SRAM），依然零 DRAM 占用。

{% enddetails %}

{% details 深度演练 3：写失效风暴延迟对比与 `Dir_i NB` 乒乓抖动诊断 %}

**题目**：
假设在一次写缺失中，目标缓存行当前以干净 Shared 状态同时驻留在 $S$ 个远程核心中（请求者自身不含该行）。单跳点对点网络传输延迟为 $L = 20\text{ ns}$，节点内部缓存/目录处理延迟为 $T_{\text{proc}} = 5\text{ ns}$（忽略网络拥塞排队延迟）。

1. **并行失效 vs 串行失效延迟量化**：在 $S = 1, 4, 32$ 三种共享者规模下，分别计算从请求者发出 `WriteMiss` 到收齐所有 `Inv-Ack` 可提交写操作的总延迟：
   - **模型 A（全位向量目录，宿主直接并行广播 `Inv` 至所有 $S$ 个共享者，各共享者直接回复 `Inv-Ack` 给请求者）**；
   - **模型 B（链表式稀疏目录，宿主向头节点发 `Inv`，每个共享者失效本地副本后沿 `next ptr` 串联转发 `Inv` 给下一个节点，尾节点最后向请求者回复统一 `Inv-Ack`）**。
2. **病态工况诊断**：某程序在 $P = 64$ 核系统上采用 $\text{Dir}_2\text{NB}$（仅支持 2 个指针、无广播淘汰策略）运行 Barnes-Hut，其中树根节点（只读常量）在每个时间步都会被全部 64 个核高频反复读取。请分析该行上将发生什么性能灾难，并说明切换至 $\text{Dir}_2\text{CV}$ 或 $\text{Dir}_2\text{B}$ 为何能彻底根治该问题。

---

**参考解答**：

1. **写失效关键路径延迟计算**：
   - **模型 A（全位向量并行失效）**：
     - 路径为：`Requestor → Home`（$L + T_{\text{proc}}$）$\to$ `Home 并行发 S 条 Inv 至各 Sharer`（$L + T_{\text{proc}}$）$\to$ `各 Sharer 并行回 Inv-Ack 给 Requestor`（$L$）。
     - 总关键路径延迟与共享者数量 $S$ **完全无关**（假设无严重拥塞）：
       $$T_{\text{parallel}}(S) = 3L + 2T_{\text{proc}} = 3 \times 20 + 2 \times 5 = \mathbf{70\text{ ns}}$$
     - 对 $S = 1, 4, 32$，关键路径延迟均为 **$70\text{ ns}$**（不过 $S=32$ 时请求者端口汇聚 32 个 Ack 会产生轻微串行接收排队，若每周期收 1 个约增 ~10–15 ns）。
   - **模型 B（链表式稀疏目录串行失效）**：
     - 路径为：`Requestor → Home`（$L + T_{\text{proc}}$）$\to$ 沿链表依次穿越 $S$ 个共享节点（每个节点需经历 1 跳网络与 1 次本地处理，共 $S(L + T_{\text{proc}})$）$\to$ `尾节点回 Ack 给 Requestor`（$L$）。
     - 总关键路径延迟随 $S$ **线性暴涨**：
       $$T_{\text{serial}}(S) = (S + 2)L + (S + 1)T_{\text{proc}} = 25S + 45\text{ ns}$$
     - 代入具体数值对比：
       - $S = 1$：$T_{\text{serial}}(1) = 70\text{ ns}$（与并行持平）；
       - $S = 4$：$T_{\text{serial}}(4) = 145\text{ ns}$（并行方案的 **2.07 倍**）；
       - $S = 32$：$T_{\text{serial}}(32) = \mathbf{845\text{ ns}}$（并行方案的 **12.1 倍**！写缺失停顿近 1 微秒）。

2. **`Dir_2 NB` 病态乒乓抖动分析与根治**：
   - **灾难成因**：树根节点是典型的“高频只读（Mostly-Read）”对象，64 个核都试图将其长期驻留在本地 L1/L2 中。但在 $\text{Dir}_2\text{NB}$ 下，目录严禁同时存在超过 2 个副本！每当第 3 个核心读取根节点时，宿主就必须强行向当前 2 个共享者之一发送 `Invalidate` 将其逐出；被逐出的核心在几条指令后再次访问根节点又触发读缺失，反过来逐出另一核心。结果造成**纯只读数据引发 100% 持续读缺失风暴与海量无意义失效流量（Read Thrashing）**，彻底摧毁并行加速比。
   - **根治原理**：切换至 $\text{Dir}_2\text{CV}$（粗位向量回退）或 $\text{Dir}_2\text{B}$（广播回退）后，**系统不再对读共享者数量设硬上限**。全部 64 个核可以毫无冲突地同时将树根节点长期缓存在本地 L1 中，享受 100% 读命中率；只有在该节点极罕见地发生写操作时，才触发一次粗向量或广播失效，完美契合“为常见情况优化”的体系结构准则。

{% enddetails %}
