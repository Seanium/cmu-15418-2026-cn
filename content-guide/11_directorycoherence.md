如果说 [Lecture 10](../10_cachecoherence/) 确立了多核缓存一致性在逻辑层必须守住的两条铁律（SWMR 与 Data-Value Invariant），并展示了小规模共享总线上如何靠监听（Snooping）维持 MESI 状态机，那么本讲（课程体系 Lecture 11；2026 秋季原课件封面编号为 Lecture 13：*Directory-Based Cache Coherence*）直击的是现代多核 Xeon 处理器、多路 cc-NUMA 服务器与大规模分布式共享内存系统（DSM）绕不开的扩展性生死线：**当处理器核心数 $P$ 从 4 扩展到 64、256 乃至 1024 时，如何在彻底废弃全局广播的前提下，以可接受的存储开销与 3-Hop 低延迟维持全局硬件缓存一致性？**

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">维度 1 · 突破 $O(P^2)$ 监听墙</div>
    <p>量化剖析广播监听在标签端口、共享总线电容与 cc-NUMA 局部性上的三重崩塌，阐明层次化监听的根节点瓶颈与目录架构的第一性原理优势。</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">维度 2 · 分布式目录与 3-Hop 事务</div>
    <p>拆解物理地址交错映射、宿主节点串行化、写失效显式 Ack 收集，以及 5-Msg → 4-Hop → 3-Hop 路径压缩背后的硬件竞态与协议死锁防患。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">维度 3 · 目录存储压缩正交轴</div>
    <p>严格推导全位向量的 $P/512$ 内存爆炸公式，量化对比有限指针（$\text{Dir}_i\text{B/NB/CV}$）、链表式稀疏目录与片上 Snoop Filter 的空间-延迟权衡。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">维度 4 · 商用硅片与多路演进</div>
    <p>解剖 Intel 从 Core i7 包容性 L3 目录，到 Xeon Mesh / Core Ultra 独立 Snoop Filter，再到多路 QPI/UPI 跨插槽 Home Agent 目录缓存的全栈实践。</p>
  </div>
</div>

---

## 一、核心脉络与第一性原理直觉

### 1.1 为什么监听协议必然撞上 $O(P^2)$ 扩展墙？

在总线监听（Snooping）协议中，每当某个核心发生缓存缺失，都必须把 `BusRd` 或 `BusRdX` 事务**广播给全系统的每一个其他核心**（Slide 3）。当 $P \le 8$ 时，共享总线同时免费提供了“广播信道”与“全局串行化顺序”，设计极其优雅；但一旦走向数十上百核，广播机制会在三个物理维度上同时崩塌：

1. **全系统监听标签查表风暴（$O(P^2)$ 扩展墙）**：
   设系统包含 $P$ 个核心，单核平均每周期（或单位时间）因私有缓存缺失发起 $\lambda$ 次一致性事务。全系统总一致性事务到达率为 $\Lambda_{\text{total}} = P \cdot \lambda$。在监听协议下，每条事务必须广播至其余 $P - 1$ 个核心并触发本地缓存 Tag Array 查表：

   $$N_{\text{snoop\_lookups}} = P \cdot \lambda \cdot (P - 1) = \Theta(P^2 \cdot \lambda)$$

   落到**单个核心的 L1/L2 标签阵列**上，其每秒需吞吐的外部监听查表次数为 $(P - 1)\lambda$。例如当 $P = 128$、单核平均每 100 周期发生 1 次缓存缺失（$\lambda = 0.01$）时，每个核心平均每周期都会收到 $1.27$ 次外部监听探针——这还没算上核心自身流水线的 Load/Store 查表！为了不堵死处理器访存流水线，硬件被迫部署**双份标签阵列**（Duplicate Tag Array）或多端口 SRAM，片上面积与静态/动态功耗随 $P$ 平方级恶化。

2. **物理互连极限与 cc-NUMA 局部性瓦解（Slide 4）**：
   在共享总线上，电气负载电容与仲裁延迟随挂载核心数线性增长，而全局串行总线的聚合带宽上限却是常数 $O(1)$。为此，大型共享内存机器（如 CMU 课件提及的 PSC Blacklight）采用 **cc-NUMA**（Cache-Coherent Non-Uniform Memory Access）或**分布式共享内存**（DSM, Distributed Shared Memory）架构——将物理内存切分后就近绑定到各个处理器节点，以换取 $O(P)$ 的聚合内存带宽与低本地延迟。然而，**如果缓存一致性协议仍依赖全局广播**，哪怕核心只访问紧邻自己的本地内存，也必须向全网 $P - 1$ 个远程节点广播探针，远程网络延迟与拥塞瞬间吞噬掉 NUMA 局部性的全部收益。

3. **层次化监听的结构性短板（Slides 5–6）**：
   一个直观的折中思路是构造**层次化监听**（Hierarchical Snoop）：将核心按组挂载到叶级小总线，再通过上级根总线把各组互连（内存可集中置于顶层，或分散绑定到各组）。其优势在于实现相对简单，可直接复用多级包容性缓存已有的过滤逻辑；但其缺陷同样致命：
   - **根节点对分带宽瓶颈**：所有跨组访问与全局广播最终都必须汇总并穿越树根互连，根部很快饱和；
   - **路径延迟偏高**：跨组通信必须“先爬树到根，再下树到目标”，延迟远高于通用点对点网络中的直连路由；
   - **拓扑受限**：强绑定树形结构，无法直接适配现代高带宽片上网络（2D Mesh、Torus、Hypercube 等非树形拓扑）。

<div class="intuition-box" markdown="1">
<div class="box-label">第一性原理直觉 · 从“广播打听”到“查表直达”</div>

监听协议之所以扩展性崩溃，根源在于它把“**当前哪些缓存持有地址 $X$ 的副本**”这一核心元数据**隐式分散**在所有私有缓存里——因为没人知道答案，所以每次缺失只能全网广播大喊一声，让所有 $P - 1$ 个核各自查账（每次通信代价 $O(P)$，全系统总代价 $O(P^2)$）。

**基于目录的缓存一致性**（Directory-Based Cache Coherence，Slide 7）只做了一次根本性的架构翻转：把每条内存行的共享状态**显式登记**在一个按物理地址唯一确定的**目录**（Directory）结构中。缓存缺失时，请求者只需发 **1 条点对点消息**直奔该地址的目录项（$O(1)$），再由协议仅向**真实持有副本的共享者集合 $S$** 发送点对点消息（代价 $O(|S|)$）。只要真实工作负载满足 $|S| \ll P$，全系统一致性开销就从平方灾难 $O(P^2)$ 降维至近似线性的 $O(P \cdot |S|)$。
</div>

### 1.2 实证基石：为什么写操作时的共享者规模 $|S| \ll P$？

目录协议在**读缺失**时天然只需点对点通信（干净行找宿主内存、脏行找唯一拥有者）；但它在**写缺失**时，仍必须向所有当前共享者发送失效消息（Slide 19）。如果每次写操作前都有全部 $P$ 个核心共享该缓存行，目录协议的写通信量就会退化回广播，甚至因为多了一跳目录查询而更慢。

决定目录协议工程成败的关键实证问题在于：**真实并行程序在发生写操作的那一瞬间，究竟有多少个核心同时缓存了目标行？**

![Slide 20：64 核系统上 Ocean、LU 与 Barnes-Hut 三个经典并行基准在写操作瞬间的共享者数量分布直方图。Ocean 中 1 个共享者占 80.98%、2 个占 15.06%、3 个占 3.04%；LU 中 1 个共享者高达 91.22%（0 个占 8.75%，60–63 区间仅占 0.22%）；Barnes-Hut 虽有长尾但 1–4 个共享者仍合计占 87.11%（含 0 个共 88.38%）。](/assets/images/11_directorycoherence_s20.png)

从上图 64 核实测直方图可以读出极其震撼的左偏规律，且原课件特别强调：**随着核数 $P$ 继续增大，写时期望共享者数量 $\mathbb{E}[|S|]$ 往往仅随 $P$ 极缓慢增长**。Slide 21 从微观访存行为上揭示了背后的五类典型数据对象：

| 共享数据对象类别 | 典型程序示例 | 共享者规模 $|S|$ | 写失效频率 | 对目录协议的流量与性能影响 |
| :--- | :--- | :---: | :---: | :--- |
| **几乎只读对象**（Mostly-Read） | Barnes-Hut 八叉树根节点、全局配置表 | 很大（接近 $P$） | 极低 | 几乎无性能冲击：虽覆盖全核，但写入极其罕见，摊薄后趋近于零 |
| **迁移型对象**（Migratory） | 临界区内交替读写的共享数据结构 | 极小（通常为 1） | 中高 | **目录最擅长场景**：每次仅在前后两位持有者之间点对点交接，与 $P$ 无关 |
| **高频读写对象** | 共享任务队列头尾指针、热计数器 | 很小 | 高 | 表现良好：两次写入间隔太短，读者来不及在缓存中堆积就被刷新 |
| **低竞争锁** | 细粒度哈希桶锁、局部对象锁 | 很小 | 低 | 几乎无一致性开销 |
| **高竞争锁** | 粗粒度全局 Test-and-Set 自旋锁 | 很大（众多自旋核） | 高 | **主要挑战场景**：解锁瞬间触发大量远程失效，需改用队列锁（如 MCS 锁，见 [Lecture 16](../16_synchronization/)） |

这两条实证推论构成了整讲的脊梁：
- **推论 1（通信层）**：目录能把绝大部分一致性消息压制在极少数节点之间，彻底摆脱广播互连依赖；
- **推论 2（存储层）**：既然绝大多数时候只有极少数核共享同一缓存行，目录元数据本身也不必按全核位宽奢侈展开——这直接催生了后文的**有限指针**与**稀疏目录**优化。

---

## 二、分布式目录架构、交互式状态机与写原子性

### 2.1 物理地址交错映射与分布式宿主节点

若把整个系统的目录集中放在单一硬件模块中，它很快就会成为比树根总线更糟的**单点吞吐瓶颈**。因此，cc-NUMA 机器与现代片上 Mesh 架构都采用**分布式目录**（Distributed Directory，Slide 9）：通过物理地址的静态位段映射（地址交错，Address Interleaving），将物理内存与其对应的目录分区共同打散并共置（Co-locate）在每一个节点上：

```text
64-bit 物理地址（Physical Address）典型位段切分：
┌───────────────────────────┬──────────────────┬────────────────────┬─────────────┐
│      Upper Tag /          │   Home Node ID   │   Local Line Idx   │ Byte Offset │
│     Memory Address        │   (log2 P bits)  │  (Directory Index) │  (6 bits)   │
└───────────────────────────┴──────────────────┴────────────────────┴─────────────┘
                                     │                    │
                                     ▼                    ▼
                          硬件静态路由至唯一宿主节点    直接定位本地内存与对应目录表项
                          (无需查全局表，无需广播)      (1 条内存缓存行 ↔ 1 条目录项)
```

在基础全位向量模型中（Slide 8），主存中的每一条缓存行都对应一条固定宽度的目录表项：

```text
位于 Home Node 的目录表项（Full Bit-Vector Directory Entry）：
┌───────────┬──────┬──────┬──────┬─────┬──────────┐
│ Dirty Bit │  P0  │  P1  │  P2  │ ... │ P_{P-1}  │
│  (1 bit)  │ (1b) │ (1b) │ (1b) │     │  (1 bit) │
└───────────┴──────┴──────┴──────┴─────┴──────────┘
      │        └─────── P 个存在位（Presence Bits）───────┘
      ├─ Dirty = 0：主存数据最新；所有 Presence[k] = 1 的节点持有干净的 Shared (S) 副本
      └─ Dirty = 1：有且仅有 1 个 Presence[k] = 1，指向唯一持有 Modified (M) 脏副本的 Owner
```

为避免后续事务追踪混淆，必须精确区分三个角色（Slide 9）：
- **宿主节点**（Home Node）：物理地址静态映射归属的节点，持有该缓存行的权威主存备份与目录表项，同时充当该地址的**全局唯一串行化点**（Serialization Point）；
- **请求节点**（Requesting Node / Requestor）：发生缓存缺失并发起一致性请求的处理器节点；
- **拥有者节点**（Owner Node）：当 `Dirty = 1` 时，唯一持有最新脏副本（`M` 态）的缓存节点。

### 2.2 交互式缓存一致性状态机对比

在进入完整目录消息流之前，请先利用下方交互式状态机对比经典监听协议（MSI `BusRd` / `BusRdX`、MESI 独占静默升级 `E→M`）与目录协议（3-Hop 读脏行 `Req→Home→Owner→Req`）在消息形态、目标状态与互连流量上的核心差异：

<div data-widget="cmu418-coherence-fsm"></div>

### 2.3 三类核心事务流与写原子性（显式 Ack 机制）

Slides 10–18 以三节点系统（$P_0, P_1, P_2$）演示了分布在不同节点上的三种典型缓存缺失。假设目标蓝色缓存行的宿主节点为 **$P_1$**，发起缺失的请求节点为 **$P_0$**。

#### 事务 1：干净行读缺失（Read Miss to Clean Line，Slides 10–11）

1. $P_0$ 根据物理地址算出宿主为 $P_1$，向 $P_1$ 点对点发送 `ReadMiss` 请求；
2. $P_1$ 查本地目录项发现 `Dirty = 0`（主存数据最新），直接从本地内存读出整条缓存行回复给 $P_0$，同时置位 `Presence[P0] = 1`。
- **总消息数**：2 条；**关键路径**：2 Hops，全程零广播、零第三方打扰。

#### 事务 2：脏行读缺失（Read Miss to Dirty Line，Slides 12–14）

当 $P_0$ 读取蓝色行时，宿主 $P_1$ 查表发现 `Dirty = 1` 且唯一置位的是 `Presence[P2] = 1`，表明 $P_1$ 主存里的数据已过期，最新副本在 $P_2$ 的私有缓存中。课件基础版（严格请求-响应模型）执行如下 5 步：

![Slide 14：基础 5 消息目录协议下的脏行读缺失完整流程。P0 先向宿主 P1 发读缺失请求（1），P1 返回拥有者编号 P2（2），P0 再直接向 P2 请求数据（3）；P2 降级为 Shared 后并行向 P0 返回数据（4）并向宿主 P1 写回数据与目录修订（5），P1 清除 Dirty 位、点亮 P0/P2 存在位并刷新主存。](/assets/images/11_directorycoherence_s14.png)

1. **消息 1（$P_0 \to P_1$）**：请求读缺失；
2. **消息 2（$P_1 \to P_0$）**：宿主告知拥有者身份（“去向 $P_2$ 拿数据”）；
3. **消息 3（$P_0 \to P_2$）**：请求者直接向拥有者 $P_2$ 索要缓存行数据；
4. **消息 4（$P_2 \to P_0$）**：$P_2$ 将本地状态由 `M` 降级为只读 `S`，把最新数据发给 $P_0$（$P_0$ 至此解除停顿）；
5. **消息 5（$P_2 \to P_1$，与消息 4 并行）**：$P_2$ 同步将数据写回宿主 $P_1$，宿主更新主存、清除 `Dirty = 0`，并将存在位更新为 `Presence = {P0, P2}`。

#### 事务 3：干净共享行写缺失与显式 Ack 收集（Write Miss，Slides 15–18）

设蓝色行当前干净（`Dirty = 0`），但同时缓存在 $P_1$ 和 $P_2$ 中（`Presence = {P1, P2}`），此时 $P_0$ 发起写缺失：

1. $P_0 \to P_1$ 发送 `WriteMiss`；
2. $P_1$ 查表获得共享者集合 $\{P_1, P_2\}$，将目录原子更新为 `Dirty = 1, Presence = {P0}`，并向 $P_0$ 返回数据与共享者列表（工业实现中也常由宿主直接代发失效包，同时告知 $P_0$ 需要收集的确认数 `ack_needed = 2`）；
3. 点对点发出 2 条 `Invalidate` 消息分别送往 $P_1$ 和 $P_2$；
4. $P_1$ 与 $P_2$ 将本地副本置为 `Invalid` 后，各自向 $P_0$ 返回 `Inv-Ack`（消息 4a、4b）；
5. **$P_0$ 必须等到全部 2 个 `Inv-Ack` 收齐后，才能真正将新值写入缓存行！**

下面用一段硬件控制器伪代码刻画**宿主目录控制器**与**请求者 MSHR（Miss Status Holding Register）**在写缺失期间如何协同保证**写原子性**（Write Atomicity）：

```c
// === Home Node 目录控制器（作为该缓存行的唯一串行化点）===
void on_home_recv_getM(LineAddr addr, NodeID req) {
    DirEntry *e = &directory[local_index(addr)];
    if (e->state == BUSY) { stall_or_nack(req); return; } // 避免并发事务交错破坏状态

    if (!e->dirty) {
        BitMask sharers = e->presence & ~(1ULL << req);   // 排除请求者自身（若为升级写）
        int inv_cnt = popcount(sharers);

        // 1. 原子更新目录，确立本次写的全局串行顺序
        e->dirty = 1;
        e->presence = (1ULL << req);

        // 2. 向请求者返回数据及必须等待的显式 Ack 总数
        send_data_resp(req, dram_read(addr), /*expected_acks=*/inv_cnt);

        // 3. 仅向真实共享者点对点发送失效消息（非广播！）
        for_each_set_bit(NodeID s, sharers) {
            send_invalidate(s, addr, /*ack_target=*/req);
        }
    } else {
        // 脏行写缺失：通过请求转发将控制权与最新数据由旧 Owner 直交给 req
        NodeID owner = find_first_set_bit(e->presence);
        e->presence = (1ULL << req);
        send_fwd_getM(owner, addr, /*new_owner=*/req);
    }
}

// === Requestor MSHR 控制器（严格阻塞直至 AckCount 归零）===
void on_req_recv_data_or_ack(MSHR *m, Msg msg) {
    if (msg.type == DATA_RESP) {
        m->line_buf = msg.data;
        m->has_data = true;
        m->ack_remaining += msg.expected_acks; // 注意：某些 Inv-Ack 可能比 DATA_RESP 更早抵达！
    } else if (msg.type == INV_ACK) {
        m->ack_remaining -= 1;                 // 允许在 DATA_RESP 前先减成负数，再被 expected_acks 抵消
    }

    if (m->has_data && m->ack_remaining == 0) {
        apply_pending_store(m->line_buf, m->store_val);
        install_cache_line(m->addr, STATE_M, m->line_buf);
        free_mshr(m); // 至此新写入才对本地及远端探针可见
    }
}
```

<div class="callout" markdown="1">
<strong>代码级细节与高频陷阱（Pitfalls）：为什么 <code>ack_remaining</code> 必须是有符号整数？且绝不可提前提交写入？</strong>

1. **网络乱序导致 Ack 先于 Data 到达**：在无序点对点互连网络（如 2D Mesh）上，由宿主代发给近邻共享者的 `Inv` 及其返回的 `Inv-Ack`（小控制包），完全可能比宿主携带 64 字节载荷的 `DATA_RESP` 更早抵达请求者！因此硬件 MSHR 计数器 `ack_remaining` 必须初始化为 `0` 且支持**有符号计数**（先收到 1 个 `Inv-Ack` 变为 `-1`，随后收到携带 `expected_acks = 2` 的 `DATA_RESP` 后相加变为 `+1`，再收 1 个 `Inv-Ack` 归 `0` 触发提交）。
2. **不等 Ack 归零即提前提交的灾难**：假如 $P_0$ 在收齐 `Inv-Ack` 前就提交了 `x = 1`，并紧接着执行 `flag = 1`；若 $P_2$ 先看到了 `flag == 1`，随后在 `Inv(x)` 抵达前读取了自己缓存里尚未失效的旧副本 `x == 0`，就会直接撕裂顺序一致性（SC）与消息传递同步语义（详见 [Lecture 20](../20_consistency/)）。在总线监听协议中，所有核在同一总线周期同步听见 `BusRdX`；而在点对点网络上，**显式 `Inv-Ack` 收集就是弥补“无全局同步广播”的唯一基石**。
</div>

---

## 三、消息路径优化：5-Msg vs. 4-Hop vs. 3-Hop 与底层硬件竞态

在基础协议里（Slides 14 & 35），一次脏行读缺失竟然要消耗 **5 条网络消息**、关键路径长达 **4 跳**（$P_0 \to P_1 \to P_0 \to P_2 \to P_0$）。每次跨节点跳跃动辄数十纳秒，如何同时压缩总流量与关键路径延迟？Slides 36–41 给出了两步经典演进。

### 3.1 脏行读缺失的三种协议精确时序对比

#### 方案 A：基础严格请求-响应协议（5 Messages，4-Hop 关键路径，Slide 35）

```text
  Requestor (P0)            Home (P1)                Owner (P2)
        │                       │                        │
        │── 1. ReadMiss(X) ────▶│ (Dirty=1, Own=P2)      │
        │◀── 2. Resp(Own=P2) ───│                        │
        │────────────── 3. DataReq(X) ──────────────────▶│ (M → S)
        │◀───────────── 4. DataResp(X) ──────────────────┤ [关键路径结束: 4 Hops]
        │                       │◀─ 5. WB(X + DirRev) ───┤ (消息 4 与 5 并行)
        │                       │ (Dirty=0, Pres={P0,P2})│
```

#### 方案 B：干预转发（Intervention Forwarding，4 Messages，4-Hop 关键路径，Slides 36–38）

既然宿主 $P_1$ 已经知道拥有者是 $P_2$，何必绕回通知 $P_0$ 再让 $P_0$ 去找 $P_2$？宿主直接向 $P_2$ 发起干预读请求，取回数据更新内存与目录后，再统一回复 $P_0$：

```text
  Requestor (P0)            Home (P1)                Owner (P2)
        │                       │                        │
        │── 1. ReadMiss(X) ────▶│ (Dirty=1, Own=P2)      │
        │                       │── 2. IntervRead(X) ───▶│ (M → S)
        │                       │◀─ 3. Data + DirRev ────┤
        │                       │ (Dirty=0, Pres={P0,P2})│
        │◀─── 4. DataResp(X) ───│                        │ [关键路径结束: 4 Hops]
```

- **收益**：总网络消息数从 5 降至 **4**，且完美保持“谁请求、谁向他回复”的严格 Request-Response 配对；
- **遗憾**：全部 4 条消息都串行压在关键路径上，延迟依然是 **4 Hops**！

#### 方案 C：请求转发（Request Forwarding，4 Messages，3-Hop 关键路径，Slides 39–41）

把请求者 ID `P0` 打包进转发请求，让 $P_2$ 直接把数据甩给 $P_0$，同时并行把写回与目录修订发回宿主 $P_1$：

```text
  Requestor (P0)            Home (P1)                Owner (P2)
        │                       │                        │
        │── 1. ReadMiss(X) ────▶│ (Dirty=1, Own=P2)      │
        │                       │── 2. FwdRead(X, P0) ──▶│ (M → S)
        │◀───────────── 3. DataResp(X) ──────────────────┤ [关键路径结束: 3 Hops!]
        │                       │◀─ 4. Data + DirRev ────┤ (消息 3 与 4 并行!)
        │                       │ (写回 DRAM, Dirty=0,   │
        │                       │  Pres={P0,P2})         │
```

| 架构指标 | 方案 A：基础协议（5-Msg） | 方案 B：干预转发（4-Hop） | 方案 C：请求转发（3-Hop） |
| :--- | :---: | :---: | :---: |
| **总网络消息数** | 5 | **4** | **4** |
| **关键路径跳数（延迟）** | 4 Hops | 4 Hops | **3 Hops（降低 25% 关键延迟）** |
| **64B 大数据包传输次数** | 2 次（$P_2 \to P_0$, $P_2 \to P_1$） | 2 次（$P_2 \to P_1$, $P_1 \to P_0$） | 2 次（$P_2 \to P_0$, $P_2 \to P_1$） |
| **是否满足纯 Request/Response** | 是 | 是 | **否**（$P_0$ 问 $P_1$，却由 $P_2$ 应答） |
| **硬件竞态与死锁防患复杂度** | 低 | 中 | **高**（需瞬态状态机 + 多虚网络） |

> **体系结构进阶提示（MOESI 协议的 `O` 状态）**：在支持 Owned（`O`）状态的 3-Hop 目录协议（如 AMD HyperTransport / Infinity Fabric）中，$P_2$ 收到 `FwdRead` 后从 `M` 转为 `O` 而非 `S`，继续承担该脏行的写回责任——于是 $P_2$ 只需向宿主发极短的纯控制确认包 `HomeAck`，彻底省去一次 64B 写回 DRAM 的大数据包传输，把带宽开销再砍一半！

### 3.2 真实芯片验证中的三大致命硬件竞态（Pitfalls）

Slide 41 末尾抛出一句极具分量的警示：*“Note: system is no longer pure request/response”*。正是这一打破，让真实芯片中 3-Hop 目录协议的验证复杂度比监听协议高出一个数量级（也是 [Lecture 12](../12_snoopimpl/) 瞬态状态机思想在点对点网络上的终极体现）：

#### 陷阱 1：脏行淘汰写回与转发请求在途撞车（Writeback-in-Flight Race）

设想下面这个在真实多核网络上每秒发生数百万次的交叉时序：

```text
  Requestor (P0)            Home (P1)                Owner (P2)
        │                       │                        │
        │── 1. ReadMiss(X) ────▶│                        │◀── P2 因容量冲突决定
        │                       │◀─── PutM(X, data) ─────┤    淘汰脏行 X，发出写回
        │                       │  ╳ (两条消息在网中擦肩!) │    (P2 进入瞬态 MI^A)
        │                       │── 2. FwdRead(X, P0) ──▶│
        │                       │                        │ ⚠ P2 收到转发时，早已
        │                       │                        │   把 X 从主缓存阵逐出！
```

- **致命错误**：若 $P_2$ 发出 `PutM` 后立刻**静默丢弃**缓存行数据并置为 `I`，那么紧随而至的 `FwdRead(X, P0)` 将扑空——要么 $P_0$ 永久死等挂死，要么返回错误旧值引发静默数据损坏（Silent Data Corruption）。
- **标准硬件解法（瞬态 `MI^A` + 写回缓冲）**：
  1. **脏行淘汰严禁静默释放**（Never Silent Eviction for `M`-state）！$P_2$ 发起 `PutM(X, data)` 后必须将数据保存在 **Writeback Buffer** 中并进入瞬态 **`MI^A`**（Modified-to-Invalid awaiting Home Ack），直到收到宿主回发的 `PutAck` 才能销毁数据。
  2. 若 $P_2$ 在 `MI^A` 状态收到 `FwdRead(X, P0)`，它立刻识别出在途撞车：直接从 Writeback Buffer 向 $P_0$ 发送 `Data(X)`（$P_0$ 照常在 3 跳内完成读取！），并将自身状态切至 **`II^A`**（数据已交接，只等宿主回执）。
  3. 宿主随后收到迟到的 `PutM(X, data)`，因其已登记向 $P_0$ 的转发，便将数据写入 DRAM、清除 `Dirty = 0`、将存在位更新为 `Presence = {P0}`（排除已淘汰的 $P_2$），并向 $P_2$ 发送 `PutAck` 完结整个事务。

#### 陷阱 2：干净共享行的静默淘汰（Silent S-Eviction）安全吗？

若 $P_2$ 仅持有**干净的 Shared (`S`)** 副本，容量冲突时能否不通知宿主而直接静默丢弃？**完全可以，且现代 CPU 普遍这么做！** 代价是宿主目录中 `Presence[P2]` 会暂时残留为 `1`（陈旧位）。将来某天 $P_0$ 发起写缺失时，$P_2$ 会收到一条针对已淘汰行的多余 `Invalidate`——$P_2$ 查本地 Tag 发现已处于 `I` 态，只需立刻向 $P_0$ 回复 `Inv-Ack` 即可，不会破坏任何正确性，却为系统省下了海量无意义的干净行淘汰消息。

#### 陷阱 3：非纯请求-响应引发的协议级获取死锁（Protocol Fetch Deadlock）

如果互连网络里所有类型的消息（`ReadMiss`、`FwdRead`、`DataResp`）挤在同一个物理缓冲队列里，3-Hop 请求转发会迅速触发**协议级死锁**：
- 节点 A 的输入队列被远端涌来的 `ReadMiss` 塞满；
- 节点 A 想处理队头请求，必须先向节点 B 发出 `FwdRead` 并等待回执；
- 但节点 B 想要释放缓冲腾出空间，正等着节点 A 消费其发出的 `DataResp`——而 `DataResp` 恰恰被堵在节点 A 满溢的单一输入队列后面！
- **标准硬件解药**：在片上网络（NoC）中划分至少 **3 个彼此独立的虚网络**（Virtual Networks，将在 [Lecture 15](../15_interconnects/) 深入剖析），按无环消息依赖拓扑严格隔离：
  - **VN0（Request）**：`ReadMiss` / `WriteMiss` / `PutM`（最低优先级，可能衍生出下级转发消息）；
  - **VN1（Forward / Invalidate）**：`FwdRead` / `FwdWrite` / `Inv`（仅衍生响应消息）；
  - **VN2（Response / Ack）**：`DataResp` / `Inv-Ack` / `PutAck`（**最高消费优先级，节点收到后无条件消耗，绝不触发任何新的网络发送**，从而在数学上彻底打破循环等待）。

---

## 四、目录存储开销数学推导与四大压缩架构

解决了通信扩展墙之后，目录协议立刻撞上了第二堵墙——**存储开销墙**。设系统共有 $P$ 个目录追踪节点、主存总容量 $C_{\text{mem}}$ 字节、缓存行大小 $B$ 字节（主流取 $B = 64\text{ B} = 512\text{ bits}$），则主存总缓存行数为 $M = C_{\text{mem}} / B$。全位向量目录的空间复杂度是 $O(M \times P)$，由此展开两条正交的压缩维度：**沿 $P$ 维度压缩**（减少每行位宽）与**沿 $M$ 维度压缩**（不再为全主存建表）。

<div class="formula-card" markdown="1">
<div class="box-label">核心定量公式 · 四大目录表示法的存储开销与相对主存占比（$B = 64\text{ B} = 512\text{ bits}$）</div>

**1. 全位向量目录（Full Bit-Vector，Slide 23）**

$$\text{Size}_{\text{full}} = M \cdot (P + 1)\text{ bits}, \qquad \text{Overhead}_{\text{full}} = \frac{M \cdot (P + 1)}{M \cdot 8B} = \frac{P + 1}{512} \approx \frac{P}{512}$$

**2. 有限指针目录（Limited Pointer $\text{Dir}_i$，Slides 25–26）**（每行 $i$ 个指针 + $f$ 位标志）

$$\text{EntryWidth}_{\text{Dir}_i} = i \cdot \lceil \log_2 P \rceil + f\text{ bits}, \qquad \text{Overhead}_{\text{Dir}_i} = \frac{i \cdot \lceil \log_2 P \rceil + f}{512}$$

当溢出切换为粗粒度位向量（$\text{Dir}_i\text{CV}$）复用指针区 $W = i \cdot \lceil \log_2 P \rceil$ bits 时，每 1 bit 管理的节点数为：

$$K = \left\lceil \frac{P}{W} \right\rceil = \left\lceil \frac{P}{i \cdot \lceil \log_2 P \rceil} \right\rceil$$

**3. 链表式稀疏目录（Chained Sparse Directory，Slides 30–31）**（每节点缓存 $C_{\text{lines}}$ 行）

$$\text{DRAM 目录开销} = M \cdot \lceil \log_2 P \rceil\text{ bits}\;\left(\text{占比 } \frac{\lceil \log_2 P \rceil}{512}\right), \qquad \text{SRAM 指针开销} = P \cdot C_{\text{lines}} \cdot 2\lceil \log_2 P \rceil\text{ bits}$$

**4. 片上基于标签的目录缓存 / Snoop Filter（Slide 42）**（过配置系数 $\alpha \in [1.5, 2.0]$）

$$\text{Entries}_{\text{SF}} = \alpha \cdot P \cdot C_{\text{lines}}, \qquad \text{Size}_{\text{SF}} = \alpha \cdot P \cdot C_{\text{lines}} \cdot (\text{TagBits} + P_{\text{vec}} + \text{StateBits}), \qquad \text{DRAM 占比} = 0\%$$
</div>

### 4.1 全位向量困境与两种朴素改良的边界（Slides 23–24）

将典型核数代入 $\text{Overhead}_{\text{full}} \approx P / 512$，立即可见其荒谬的膨胀速度（设单机主存 $C_{\text{mem}} = 1\text{ TB}$）：

- $P = 64$：开销 $64 / 512 = \mathbf{12.5\%}$（$128\text{ GB}$ 目录，勉强可忍）；
- $P = 256$：开销 $256 / 512 = \mathbf{50\%}$（$512\text{ GB}$ 目录）；
- $P = 512$：开销 $512 / 512 = \mathbf{100\%}$（目录与全部 DRAM 等大，达 $1\text{ TB}$！）；
- $P = 1024$：开销 $1024 / 512 = \mathbf{200\%}$（光存元数据就要花掉两倍主存容量，$2\text{ TB}$！）。

Slide 24 首先剖析了在全位向量框架内的两种直接改良：
1. **增大缓存行大小 $B$（缩减 $M$ 项）**：把 $B$ 从 64 B 扩到 256 B 确实能让目录缩小 4 倍，但**工程陷阱极大**——结合 [Lecture 08](../08_progperf2/) 与 [Lecture 10](../10_cachecoherence/) 的实证曲线，过大的缓存行会急剧恶化**伪共享**（False Sharing）与无效带宽浪费，导致并行程序加速比崩盘。
2. **多核分组为单一目录节点（缩减 $P$ 项）**：把每 8 或 16 个核心打包成一个片内监听簇（或整颗 Socket），跨簇目录只为每个簇分配 1 个存在位，将 $P$ 直接缩减一个数量级，形成“簇内监听 + 簇间目录”的实用混合层次。

### 4.2 有限指针方案：为常见情况优化（Slides 25–28）

既然第 1.2 节的直方图证明绝大多数缓存行在写入时仅由 1–4 个核共享，我们根本没必要在每个目录项里为从未碰过该行的上千个核预留空比特——只需存储最多 $i$ 个指向共享者的节点 ID 指针即可。

以 $P = 1024$（单指针 $\log_2 1024 = 10\text{ bits}$）、$i = 4$ 个指针、$f = 2$ 个标志位为例：每行目录宽度从 $1025\text{ bits}$ 断崖跌至 $42\text{ bits}$，相对 DRAM 开销从 **$200\%$ 骤降至 $8.2\%$**（压缩超过 24 倍！）。

**核心工程问题：当第 $i + 1$ 个核心来读同一行导致指针槽溢出时怎么办？** 这正是体系结构黄金法则 **“Optimize for the Common Case”**（Slide 27）的教科书典范——让常见情况（$\le i$ 个共享者）极简极快，同时为罕见溢出提供 100% 正确的保底退化机制（Slide 26）：

| 溢出回退策略 | 标准记法 | 硬件机制与位宽复用 | 核心优势 | 致命短板与病态工况 |
| :--- | :---: | :--- | :--- | :--- |
| **广播回退** | $\text{Dir}_i\text{B}$ | 置位 1-bit 溢出标志；写时向全网广播 `Inv` | 不驱逐读共享者，控制逻辑最简 | 强依赖底层互连支持广播，写时引发全网广播风暴 |
| **无广播淘汰替换** | $\text{Dir}_i\text{NB}$ | 拒绝 $> i$ 个副本共存；强制向某旧共享者发 `Inv` 并顶替其槽位 | **彻底不依赖广播**，适配任意 NoC 拓扑 | **只读抖动灾难**：若高频只读热点（如 Barnes-Hut 树根）被超过 $i$ 核并发读取，将陷入永无止境的互相踢出乒乓抖动（Thrashing） |
| **粗粒度位向量回退** | $\text{Dir}_i\text{CV}$ | 溢出时将原有 $W = i\lceil\log_2 P\rceil$ bits 指针区切换为粗位向量，每 1 bit 管 $K = \lceil P/W \rceil$ 个核 | **无广播、不驱逐只读副本、零额外存储** | 写时存在假阳性（过度失效同组内未缓存该行的核心）；需额外 1 bit 模式位区分指针态与粗向量态 |

代入 $P = 1024$、$i = 4$ 的 $\text{Dir}_4\text{CV}$：指针区共 $W = 40\text{ bits}$，溢出后每 1 bit 管 $K = \lceil 1024 / 40 \rceil = 26$ 个节点。写时虽然每个置位比特会向同组额外发出约 25 条多余失效，却完全避免了 1024 核全网广播，更彻底根治了 $\text{Dir}_4\text{NB}$ 的只读抖动灾难。

### 4.3 链表式稀疏目录：向空目录项开刀（Slides 29–32）

有限指针压缩了 $P$ 维度，但依然受困于主存总行数 $M$。Slide 29 点出了另一个惊人的稀疏事实：假设每节点配有 1 MB 私有缓存与 1 GB DRAM，主存容量是缓存的 1000 倍——这意味着任意时刻 **99.9% 的主存缓存行根本不在任何缓存里，99.9% 的目录项全是空的！**

**链表式稀疏目录**（Chained / Linked-List Sparse Directory，如 IEEE SCI 标准）彻底重构了元数据存放位置（Slide 30）：宿主 DRAM 目录中每行只存 **1 个指向链表头部的指针**（最新读者），而把双向链表指针（`prev ptr`、`next ptr`）作为附加元数据塞进每个处理器缓存行的 SRAM 标签旁：

```text
  Home Node DRAM 目录（每行仅存 1 个头指针）
  ┌──────────────┬───────────┐
  │ Cache Line X │ Head = P0 │───────────────────────────────────┐
  └──────────────┴───────────┘                                   ▼
                                                 ┌──────────────────────────────┐
                                                 │ Node 0 Cache (Head / 最新读者)│
                                                 │ prev=Home | Line Data | nxt=P1│
                                                 └──────────────┬───────────────┘
                                                                │  ▲
                                                                ▼  │
                                                 ┌──────────────────────────────┐
                                                 │ Node 1 Cache                 │
                                                 │ prev=P0   | Line Data | nxt=P2│
                                                 └──────────────┬───────────────┘
                                                                │  ▲
                                                                ▼  │
                                                 ┌──────────────────────────────┐
                                                 │ Node 2 Cache (Tail)          │
                                                 │ prev=P1   | Line Data | nxt=∅ │
                                                 └──────────────────────────────┘
```

- **读缺失**：将请求节点插入链表头部（更新宿主 Head 与原头节点的 `prev`）；
- **缓存淘汰**：必须在并发环境下执行分布式双向链表节点摘除（修补前后邻居指针，极易陷入死锁与竞态）；
- **写缺失的致命代价（Slides 31–32）**：虽然主存侧目录开销在 $P = 1024$ 时被压到极致的 $10 / 512 \approx \mathbf{1.95\%}$，但写失效消息无法并行发射，只能沿着 `next` 指针**串行逐跳传递**！当存在 $S$ 个共享者时，全位向量写失效关键路径是 **$O(1)$ 跳并行**，而链表式稀疏目录退化为 **$O(S)$ 跳串行**，延迟线性恶化。

### 4.4 基于标签的片上目录缓存 / Snoop Filter（Slide 42 现代主流）

面对现代服务器动辄数 TB 的主存（Slide 42：*“Terabytes of memory are just too large”*），连 $1.95\%$ 的 DRAM 目录都是沉重负担且访问 DRAM 查目录延迟过高。现代高端多核 CPU 最终收敛至**基于标签的片上稀疏目录**（Tag-Based Sparse Directory / Directory Cache，商用常称 **Snoop Filter**）：

- **与主存容量 $M$ 彻底解耦**：全系统任意时刻最多只有 $P \cdot C_{\text{lines}}$ 条缓存行驻留在所有私有缓存中，因此目录本身干脆做成一块**组相联片上 SRAM 缓存**，总表项数仅设为全片私有缓存总行数的 $\alpha$ 倍（过配置系数 Over-provisioning Factor，典型取 $\alpha = 1.5 \sim 2.0$ 以压低组冲突概率）。无论服务器插了 64 GB 还是 **16 TB DRAM**，Snoop Filter 面积几乎纹丝不动！
- **冲突淘汰与反向失效**（Back-Invalidation）：因为 Snoop Filter 容量有限，当某一组相联集合全满、新缓存行需要分配目录项时，硬件必须挑出一个旧目录项（Victim）作为牺牲品，并向该牺牲项记录的所有私有缓存持有者发送**反向失效**（Back-Invalidation），强行将对应行从私有 L1/L2 驱逐（若为脏行则先触发写回），以此严格维持“**全片私有缓存行集合 $\subseteq$ Snoop Filter 追踪集合**”的包容性不变量。提高过配置系数 $\alpha$ 与组相联度（如 16-way）即可将冲突反向失效压到几乎为零。

### 4.5 四大目录架构终极量化对比

基准场景：$P = 1024$ 核、$B = 64\text{ B}$、每核 1 MB 私有 L2、每核 1 GB DRAM（总 DRAM = 1 TB）。

| 目录表示方案 | 空间复杂度 | $P=1024$ 时相对 DRAM 占比 | 写失效关键路径（$S$ 个共享者） | 工程核心权衡 |
| :--- | :---: | :---: | :---: | :--- |
| **全位向量**（Full Bit-Vector） | $O(M \cdot P)$ | **200%**（完全不可行） | **$O(1)$ 并行** | 逻辑最简、延迟最优，但主存元数据爆炸 |
| **有限指针粗向量**（$\text{Dir}_4\text{CV}$） | $O(M \cdot i\log P)$ | **~8.2%** | **$O(1)$ 并行** | 性价比极佳；溢出后同组存在少量冗余假阳性失效 |
| **链表式稀疏目录**（Chained） | $O(M\log P + C_{\text{tot}}\log P)$ | **~1.95%** + 少量 SRAM | **$O(S)$ 串行** | 存储极省，但写延迟随 $S$ 线性恶化且分布式摘链复杂 |
| **片上 Snoop Filter**（$\alpha = 2$） | $O(\alpha \cdot C_{\text{tot}} \cdot (\text{Tag} + P))$ | **0% DRAM**（纯片上 SRAM） | **$O(1)$ 并行** | **现代硅片绝对主流**：与 TB 级主存解耦，仅有极低概率冲突反向失效 |

---

## 五、商用硅片解剖：Intel 单片与多路目录一致性演进

理论上的目录原语在真实芯片上从来不是孤立使用的，而是通过**层次化过滤 + 稀疏化缓存 + 跨路目录缓存**三层叠加协同工作。Slides 42、44、45 完整勾勒了 Intel 处理器跨越多代产品的目录架构演进。

### 5.1 从 Core i7 包容性 L3 目录到 Xeon Mesh / Core Ultra 独立 Snoop Filter

![Slide 42：现代 Intel CPU 的两级片上目录缓存（Snoop Filter）层次架构。面对 TB 级主存，片上采用分布式目录缓存追踪；L2 过滤 L0/L1 私有缓存，Xeon 将 L2 挂载于 2D NoC Mesh 并通过 UPI 互联远端插槽，Core Ultra 将 P-core 与 E-core 簇及 GPU/NPU Tiles 挂载于 NoC Ring 上。](/assets/images/11_directorycoherence_s42.png)

1. **早期 Core i7（Slide 44：包容性 L3 兼职片上稀疏目录）**：
   - 4 颗核心通过**片上环形互连**（Ring，而非共享总线！）共享包容性 L3 缓存（Inclusive LLC）。
   - 因为 L3 严格满足**包容性**（Inclusion Property）——任何驻留在某颗核心私有 L2 中的缓存行，必然在 L3 中有一席之地——架构师只需在每条 L3 缓存行的 Tag 旁附带 **4 bits 的 Core Valid Bits**，就以近乎零额外查找硬件的代价，实现了一个 $P = 4$、表项数 $M = \text{L3 行数}$ 的片上稀疏目录！当某核 L2 写缺失时，L3 只向置位的 L2 定向发送失效，避免沿 Ring 向其余无辜核心盲目广播。
2. **现代 Xeon Mesh 与 Core Ultra（Slide 42：非包容性 L3 + 独立分布式 Snoop Filter）**：
   - 随着现代核内私有 L2 膨胀至 2 MB 乃至更大（如 Xeon Emerald Rapids / Granite Rapids），若继续死守 L3 包容性，单是复制全部私有 L2 的数据就会吞掉绝大部分宝贵的 L3 容量。
   - 因此，现代 Xeon 将 L3 改为**非包容性**（Non-Inclusive Victim Cache），在片上 2D NoC Mesh 的每个 Tile（CHA, Caching and Home Agent）旁独立部署一块**分布式片上 Snoop Filter**（纯标签 + 存在位向量，不存 64B 数据载荷！），专门维护跨核心 L2 的共享状态；而在核内则由 **L2 过滤 L0/L1**，构成清爽的两级层次过滤。
   - 在消费级异构 **Core Ultra** 平台上，同样延续两级过滤，但片上采用 NoC Ring 互连——节点既包含性能核（P-core），也包含**能效核簇**（E-core Cluster，簇内共享 L2，作为单一目录节点缩减 $P$），并无缝纳管片上 GPU、NPU 等异构 Tile，实现全 SoC 统一缓存一致性。

### 5.2 多路服务器系统：片内 L3 目录 + Home Agent 目录缓存 + DRAM 内存目录

当系统从单颗芯片扩展到多路（Multi-Socket）服务器时，跨芯片链路（QPI / UPI）的带宽比片内 Mesh 珍贵一个数量级，延迟更是高达数十上百纳秒。Slide 45 揭示了 Intel 多路服务器的经典双层协同架构：

![Slide 45：多路 Intel 服务器的双层目录一致性架构。每个插槽内部依靠共享 L3 目录过滤核间流量；跨 QuickPath Interconnect (QPI) 的插槽间一致性由各插槽内存控制器前的 Home Agent 管理，其内置 16 KB 高速 Dir Cache 缓存热点行的跨路状态，全量跨路目录存放在本地 DRAM 中。](/assets/images/11_directorycoherence_s45.png)

沿一条跨路访存请求自底向上追踪，各硬件代理各司其职：
- **第一层（片内过滤：L3 目录 + Cache Agent）**：本插槽 4 颗核心的 L1/L2 缺失首先由共享 L3 目录在片内消解；只有当 L3 未命中或需要跨插槽协同升级时，才由 **Cache Agent** 将请求送上 QPI/UPI 链路。
- **第二层（跨路宿主：Home Agent + 16 KB Dir Cache + In-Memory Directory）**：
  - 跨路目录只需按**插槽粒度**（Socket Granularity）追踪，大幅压缩 $P$ 维度——在商用 2/4/8 路服务器中，每条 64B 内存行的跨路目录元数据往往只需数比特，工程上常直接借用 DRAM 物理内存条上的 **ECC 冗余位**（Unused ECC Bits）“免费”存放内存目录，实现近乎 0% 额外 DRAM 容量开销！
  - **隐藏 DRAM 查表延迟**：如果每次跨路请求都必须先读一次 DRAM（~60 ns）才能知道目录状态，延迟将不可接受；因此在内存控制器前方紧贴部署的 **Home Agent** 中集成了高速 **16 KB 目录缓存**（Dir Cache），把最活跃内存行的跨路目录项留在片上 SRAM 中，命中时瞬间完成判断与转发。

<div class="callout" markdown="1">
<strong>体系结构终极收束：四重正交技术的组合艺术</strong>

没有任何一种单一教科书方案能独自撑起百核、多路、TB 级主存的现代数据中心。真实商用硅片实际上把本讲的四项核心武器乘在了一起：<strong>层次化分组</strong>（L2 过滤 L1、E-core 簇、Socket 过滤 Core） $\times$ <strong>片上稀疏化 Snoop Filter</strong>（彻底解耦 TB 级 DRAM） $\times$ <strong>3-Hop 请求转发</strong>（压缩远程脏行关键路径） $\times$ <strong>Home Agent 高速目录缓存</strong>（掩盖 DRAM 目录访问延迟）。
</div>

---

## 六、互动实验引导与工程自测题

### 6.1 交互状态机与课堂检查点复盘

回到第 2.2 节的交互式状态机组件 `<div data-widget="cmu418-coherence-fsm"></div>`，结合原课件 Slide 22 的 Lecture Checkpoint 1，依次切换四个按钮并自我检验以下三个关键问题：
1. 为什么在 `MSI: PrWr (S→M)` 与 `MESI: PrRd (I→E→M)` 中，监听协议靠“总线监听”获知他核状态，而切换至 `Directory: 3-Hop 读脏行` 后，请求者不再广播、必须先询问 Home？
2. 目录以什么粒度（缓存行 vs. 内存页）追踪哪些核心元数据（Dirty 位与 Presence 位/指针）？
3. 在写缺失时，为什么目录协议比监听协议多出了显式 `Inv-Ack` 收集阶段？

### 6.2 硬核工程自测题（点击展开精解）

<details class="problem-details">
<summary>自测题 1：3-Hop 请求转发与“脏行淘汰写回 vs. 转发请求”在途竞态排错</summary>
<div class="details-body" markdown="1">

**题目场景**：
考虑采用 **3-Hop 请求转发**的 MESI 分布式目录系统。缓存行 `X` 的宿主节点为 $H$，初始时 `X` 以 `Modified (M)` 状态驻留在拥有者 $O$ 的私有缓存中（最新值 `X = 42`），宿主 $H$ 主存中为旧值 `X = 0`，目录表项为 `Dirty = 1, Presence = {O}`。

1. **正常 3-Hop 路径**：若请求者 $R$ 对 `X` 发起读缺失（`GetS`），列出每一步消息、目录与缓存状态转换，并指出总消息数与关键路径跳数。
2. **在途竞态排错**：如果在 $R$ 向 $H$ 发出 `GetS(X)` 的同时，节点 $O$ 因缓存容量冲突恰好决定淘汰脏行 `X` 并向 $H$ 发出 `PutM(X, data=42)`。两条消息在网中擦肩而过（`GetS` 先到 $H$，导致 $H$ 向 $O$ 发出 `FwdGetS(X, R)`；随后 `PutM` 才抵达 $H$）。
   - 如果 $O$ 在发出 `PutM` 后立即释放本地缓存行并置为 `I`（静默释放），会导致什么严重后果？
   - 请使用瞬态状态（如 `MI^A`、`II^A`）完整写出硬件控制器如何零丢包、零重传地化解该竞态，并验证最终全局状态是否满足 SWMR 与数据值不变量。

---

**解析与推导**：

1. **正常 3-Hop 读缺失流程（共 4 条消息，关键路径 3 跳）**：
   - **Hop 1**：$R \to H$ 发送 `GetS(X)`，$R$ 的 MSHR 进入瞬态 `IS^D`（等待数据）。
   - **Hop 2**：$H$ 查表见 `Dirty = 1, Presence = {O}`，将目录置为在途瞬态，向 $O$ 转发 `FwdGetS(X, requestor=R)`。
   - **Hop 3（两条消息并行发送）**：
     - $O$ 收到 `FwdGetS` 后，将本地缓存行由 `M` 降级为 `S`；
     - **消息 3a（关键路径）**：$O \to R$ 发送 `Data(X=42)`，$R$ 装入缓存并由 `IS^D` 转为 `S`，**读缺失在 3 跳内完成**；
     - **消息 3b（后台并行）**：$O \to H$ 发送 `WB_Data(X=42)`，$H$ 更新主存 `X = 42`、清零 `Dirty = 0`、置 `Presence = {O, R}`。

2. **在途写回撞车竞态的正确硬件解法**：
   - **静默释放的灾难**：若 $O$ 提前丢弃 `X=42`，则当 `FwdGetS(X, R)` 到达 $O$ 时本地已无数据。若直接忽略转发，$R$ 将无限期死等（Hung/Deadlock）；若胡乱回传空行，则引发静默数据损坏。
   - **基于 `MI^A` + Writeback Buffer 的无重试闭环**：
     1. $O$ 淘汰脏行 `X` 时，将 `42` 移入写回缓冲，向 $H$ 发 `PutM(X, 42)`，本地状态由 `M` 转为瞬态 **`MI^A`**（等待宿主写回确认 `PutAck`）。
     2. 在收到 `PutAck` 前，$O$ 收到 `FwdGetS(X, R)`，立即识别在途撞车：从 Writeback Buffer 直接向 $R$ 发送 `Data(X=42)`，本地状态转为 **`II^A`**（数据已转交，仅等宿主回执销毁缓冲）。
     3. $R$ 照常在 3 跳内收到 `Data(X=42)` 并转为 `S`，对竞态完全无感。
     4. $H$ 随后收到迟到的 `PutM(X, 42)`：结合此前已记录的 `FwdGetS(X, R)` 瞬态，$H$ 将 `42` 写入 DRAM、清除 `Dirty = 0`，将存在位精确更新为 **`Presence = {R}`**（切记不包含已淘汰的 $O$！），并向 $O$ 回复 `PutAck`。
     5. $O$ 收到 `PutAck` 后从 `II^A` 释放写回缓冲，彻底进入 `I` 态。
   - **终态不变量校验**：主存 `X = 42`（Clean）、目录 `Dirty = 0, Presence = {R}`、$R$ 持 `S (42)`、$O$ 为 `I`——完美守住 SWMR 与数据值不变量！

</div>
</details>

<details class="problem-details">
<summary>自测题 2：512 核 1 TB cc-NUMA 系统五种目录架构的精确容量核算</summary>
<div class="details-body" markdown="1">

**题目条件**：
某大规模 cc-NUMA 机器共有 $P = 512$ 个核心，每核绑定本地物理内存 $2\text{ GB}$（整机总 DRAM $C_{\text{mem}} = 1024\text{ GB} = 1\text{ TB}$），每核拥有私有 L2 缓存 $1\text{ MB}$，系统缓存行大小 $B = 64\text{ B}$。主存总缓存行数为 $M = 1\text{ TB} / 64\text{ B} = 2^{34}$ 行。

请分别精确计算以下 5 种目录架构的**总存储容量（GB 或 MB）**与**相对总 DRAM 的容量占比**：
1. 原始全位向量目录（每行 $P$ 位存在位 + 1 位脏位）。
2. 8 核簇层次化全位向量目录（每 8 核构成一个片内监听节点，目录追踪节点数 $P' = 512 / 8 = 64$，每行 $P' + 1$ bits）。
3. 有限指针粗向量目录 $\text{Dir}_4\text{CV}$（每行 4 个核心指针 + 2 位状态/模式位）；并求溢出切换至粗位向量模式时，每个比特最少需管理多少个核心。
4. 链表式稀疏目录（计算 DRAM 目录与全部私有 L2 SRAM 内双向指针各自的总容量）。
5. 片上基于标签的 Snoop Filter（过配置系数 $\alpha = 2$，按 8 核一簇即 $P' = 64$ 追踪，每表项含 32-bit Tag + 64-bit 簇存在位向量 + 2-bit 状态位）；并分析将整机主存扩容 16 倍至 $16\text{ TB}$ 时，该 Snoop Filter 的增量成本。

---

**解析与推导**：

基础参数：$M = 2^{34}$ 行，总 DRAM $= 1024\text{ GB}$，单核心指针宽 $\lceil \log_2 512 \rceil = 9\text{ bits}$，全系统私有 L2 总行数 $C_{\text{tot}} = 512 \times (1\text{ MB} / 64\text{ B}) = 2^{23}$ 行（总 L2 容量 $512\text{ MB}$）。

1. **原始全位向量目录**：
   - 每行位宽：$512 + 1 = 513\text{ bits}$。
   - 相对 DRAM 占比：$\dfrac{513}{512} \approx \mathbf{100.20\%}$；总容量：$1024 \times \dfrac{513}{512} = \mathbf{1026\text{ GB}}$（比整机内存还大！）。

2. **8 核簇层次化全位向量（$P' = 64$）**：
   - 每行位宽：$64 + 1 = 65\text{ bits}$。
   - 相对 DRAM 占比：$\dfrac{65}{512} \approx \mathbf{12.70\%}$；总容量：$1024 \times \dfrac{65}{512} = \mathbf{130\text{ GB}}$（直降 8 倍，但在 TB 级内存下仍耗费可观 DRAM）。

3. **有限指针粗向量目录 $\text{Dir}_4\text{CV}$**：
   - 指针区宽 $W = 4 \times 9 = 36\text{ bits}$，加 2 位标志共 $38\text{ bits/line}$。
   - 相对 DRAM 占比：$\dfrac{38}{512} \approx \mathbf{7.42\%}$；总容量：$1024 \times \dfrac{38}{512} = \mathbf{76\text{ GB}}$。
   - **粗向量粒度**：复用 $36\text{ bits}$ 区域，每 1 bit 至少管理 $K = \lceil 512 / 36 \rceil = \mathbf{15}$ 个核心（工程上常取规整的 32 bits，每 bit 管 $512 / 32 = 16$ 核，便于移位解码）。

4. **链表式稀疏目录**：
   - **DRAM 侧**：每行 1 个 9-bit 头指针 + 1-bit 状态 = $10\text{ bits}$，占比 $\dfrac{10}{512} \approx \mathbf{1.95\%}$，总容量 **$20\text{ GB}$ DRAM**。
   - **SRAM 侧**：全部 $2^{23}$ 条 L2 行各存 `prev`、`next` 两个 9-bit 指针，共 $2^{23} \times 18\text{ bits} = \mathbf{18\text{ MB}}$ SRAM（仅占总 L2 容量的 $3.5\%$）。

5. **片上 Snoop Filter（$\alpha = 2, P' = 64$）**：
   - 总表项数：$\alpha \cdot C_{\text{tot}} = 2 \times 2^{23} = 2^{24}$ 项；每项宽 $32 + 64 + 2 = 98\text{ bits} = 12.25\text{ B}$。
   - 总片上 SRAM 容量：$2^{24} \times 12.25\text{ B} = \mathbf{196\text{ MB}}$（均摊至 64 颗 8 核簇芯片，每簇仅需 $\mathbf{3.06\text{ MB}}$ SRAM），**DRAM 占用为 $0\text{ GB}$（$0\%$）**！
   - **扩容至 16 TB 主存的弹性**：物理地址仅增加 $\log_2 16 = 4\text{ bits}$ Tag，表项数完全不变！总 SRAM 增量仅为 $2^{24} \times 4\text{ bits} = \mathbf{8\text{ MB}}$（每簇仅多 128 KB），DRAM 占用依然为 **$0\%$**——这就是现代多核服务器全面倒向 Snoop Filter 的决定性数学原因。

</div>
</details>

<details class="problem-details">
<summary>自测题 3：并行失效 vs. 链表串行失效延迟量化，以及 Dir_2 NB 只读乒乓抖动诊断</summary>
<div class="details-body" markdown="1">

**题目**：
在一次写缺失中，目标行当前以干净 `S` 状态驻留在 $S$ 个远程核的私有缓存中（请求者自身不含该行）。设点对点单跳网络延迟 $L = 20\text{ ns}$，节点内部缓存/目录处理延迟 $T_{\text{proc}} = 5\text{ ns}$（忽略网络拥塞排队）。

1. **写失效关键路径延迟**：当 $S = 1, 4, 32$ 时，分别计算从请求者发出 `WriteMiss` 到收齐确认并允许提交写入的总延迟：
   - **模型 A（全位向量并行失效）**：宿主查表后并行向全部 $S$ 个共享者发送 `Inv`，各共享者失效后直接并行回复 `Inv-Ack` 给请求者；
   - **模型 B（链表式稀疏目录串行失效）**：宿主向头节点发 `Inv`，每个共享者失效本地行后沿 `next` 指针串联转发 `Inv` 给下一节点，尾节点最后向请求者回复统一 `Inv-Ack`。
2. **病态工况诊断**：某 64 核系统采用 $\text{Dir}_2\text{NB}$（每行 2 个指针、溢出淘汰无广播）运行 Barnes-Hut，其中只读的八叉树根节点在每个时间步被全部 64 核高频读取。分析该缓存行上将发生什么性能灾难，并解释改为 $\text{Dir}_2\text{CV}$ 或 $\text{Dir}_2\text{B}$ 为何能彻底根治。

---

**解析与推导**：

1. **并行 vs. 串行失效延迟对比**：
   - **模型 A（全位向量并行失效）**：
     路径为 `Req → Home`（$L + T_{\text{proc}}$） $\to$ `Home 并行发 Inv 至各 Sharer`（$L + T_{\text{proc}}$） $\to$ `Sharer 并行回 Inv-Ack 给 Req`（$L$）：
     $$T_{\text{parallel}}(S) = 3L + 2T_{\text{proc}} = 3 \times 20 + 2 \times 5 = \mathbf{70\text{ ns}}$$
     对 $S = 1, 4, 32$，理想关键路径延迟恒为 **$70\text{ ns}$**（与 $S$ 无关，仅在 $S = 32$ 时请求者单端口串行接收 32 个 Ack 会带来约 10–15 ns 的轻微端口排队增量）。
   - **模型 B（链表串行失效）**：
     路径为 `Req → Home`（$L + T_{\text{proc}}$） $\to$ 沿链表依次穿越 $S$ 个共享节点（$S(L + T_{\text{proc}})$） $\to$ `尾节点回 Ack 给 Req`（$L$）：
     $$T_{\text{serial}}(S) = (S + 2)L + (S + 1)T_{\text{proc}} = 25S + 45\text{ ns}$$
     代入具体数值：
     - $S = 1$：$T_{\text{serial}}(1) = \mathbf{70\text{ ns}}$（与并行持平）；
     - $S = 4$：$T_{\text{serial}}(4) = \mathbf{145\text{ ns}}$（并行方案的 **2.07 倍**）；
     - $S = 32$：$T_{\text{serial}}(32) = \mathbf{845\text{ ns}}$（并行方案的 **12.1 倍**，单次写缺失停顿逼近 1 微秒！）。

2. **$\text{Dir}_2\text{NB}$ 只读乒乓抖动诊断与根治**：
   - **灾难成因**：树根节点属于典型的“高频只读（Mostly-Read）”对象，全部 64 个核都试图将其长期驻留在本地 L1/L2 中。但 $\text{Dir}_2\text{NB}$ 死硬规定全系统最多只能有 2 个副本同时存活！只要第 3 颗核心发起读请求，宿主就必须强行向当前 2 个持有者之一发送 `Inv` 将其踢出；被踢出的核心几纳秒后再次访问树根又发生读缺失，反过来再踢出另一颗核心。结果导致**纯只读数据爆发 100% 持续读缺失风暴与海量无意义远程失效流量**，整机吞吐崩塌。
   - **根治原理**：切换至 $\text{Dir}_2\text{CV}$（或 $\text{Dir}_2\text{B}$）后，第 3 颗核心读取时仅触发目录表示切换为粗位向量（或置位广播标志），**允许全部 64 颗核心同时持久缓存树根节点**！由于树根节点几乎只读不写，粗向量假阳性或广播回退的写代价在整个时间步内几乎为零，读缺失率瞬间归零。

</div>
</details>

<details class="problem-details">
<summary>自测题 4：Snoop Filter 反向失效的连锁代价与写原子性缺陷反例构造</summary>
<div class="details-body" markdown="1">

**题目**：
1. **片上 Snoop Filter 过配置系数 $\alpha$ 退化分析**：某 32 核芯片的分布式 Snoop Filter 为了节省 SRAM 面积，把总表项数压缩到 $\alpha = 1.0$（恰好等于全片私有 L2 总行数）且采用 4 路组相联；而每颗核心的私有 L2 却是 8 路组相联。当多核各自访问互不共享的独立私有数据时，为什么仍会频繁发生**跨核反向失效**（Back-Invalidation）并显著拖慢单线程性能？
2. **写原子性缺陷反例**：在无序点对点网络上的目录系统中，假设请求者 $P_0$ 在发出 `WriteMiss(x)` 并收到宿主返回的新数据后，**没有等待 `Inv-Ack` 归零**就立刻把 `x = 1` 写入本地缓存，随后继续执行 `flag = 1`（`flag` 位于另一条宿主为 $P_2$、当前仅 $P_0$ 独占的缓存行上）。请构造一个精确的硬件消息交错时序，证明 $P_1$ 会读出违反顺序一致性的结果 `flag == 1 && x == 0`。

---

**解析与推导**：

1. **Snoop Filter 冲突反向失效的机理**：
   - 即使所有核心的数据完全私有互不共享，**32 颗核心中恰好映射到同一 Snoop Filter Set Index 的不同物理地址会同时争抢该集合仅有的 4 个目录槽位**（统计学上的“生日悖论”碰撞）。
   - 更致命的是，单核 L2 本身是 8 路组相联，哪怕仅 1 颗核心往同一个组里塞入 5 条缓存行，若它们同时哈希到 Snoop Filter 的同一个 4 路集合中，第 5 条行就会强行触发 Snoop Filter 淘汰第 1 条目录项，并向该核心发送**反向失效**，把仍在热用的 L2 缓存行硬生生踢掉！
   - **工业应对**：必须同时提高 Snoop Filter 的**过配置系数**（典型 $\alpha = 1.5 \sim 2.0$）与**组相联度**（典型 12–16 路），并采用高质量物理地址哈希函数打散不同核的映射集合，才能将冲突反向失效压至可忽略水平。

2. **省略 `Inv-Ack` 导致违背一致性的精确反例**：
   初始状态：`x = 0`（干净共享在 $P_1$ 缓存中，宿主为 $H_x$）；`flag = 0`（$P_0$ 独占 `M` 态，宿主为 $H_f$）。
   - **Step 1**：$P_0$ 执行 `x = 1`，向 $H_x$ 发 `WriteMiss(x)`。$H_x$ 更新目录为 `Dirty=1, Own=P0`，返回数据给 $P_0$，并向 $P_1$ 发出 `Inv(x)`（假设这条发往 $P_1$ 的消息在网络中遭遇临时拥塞延迟）。
   - **Step 2（违规提前提交）**：$P_0$ 收到数据后不等 $P_1$ 的 `Inv-Ack(x)`，直接写入 `x = 1`，紧接着在本地独占缓存中瞬间完成 `flag = 1`。
   - **Step 3**：$P_1$ 执行自旋等待 `while (flag == 0) {}`，向 $H_f$ 发读缺失经 3-Hop 从 $P_0$ 拿到了最新值 `flag == 1`，跳出循环！
   - **Step 4**：$P_1$ 紧接着执行 `r = x`。此时拥塞中的 `Inv(x)` 尚未抵达 $P_1$，$P_1$ 的私有缓存中 `x` 依然处于有效的 `S` 态（旧值 `0`），于是 $P_1$ 本地命中直接读出 **`r = 0`**！
   - **结论**：$P_1$ 观测到了 `flag == 1` 却读到了 `x == 0`，彻底破坏了程序员赖以构建无锁同步与消息传递的因果序。唯有强制 $P_0$ 在 `AckCount == 0` 前不得提交 `x = 1`（进而推迟后续 `flag = 1` 对外可见），才能确保 $P_1$ 看到 `flag == 1` 时本地旧 `x` 必定早已失效。

</div>
</details>

---

**延伸阅读与课程衔接**：本讲完成了从广播监听（[Lecture 10](../10_cachecoherence/)）到点对点可扩展目录的架构跃迁；下一讲 [Lecture 12：监听协议硬件实现](../12_snoopimpl/) 将把视角进一步下探至微架构电路层，系统剖析非原子拆分事务总线上的瞬态状态机与 Writeback 竞态；而本讲提及的协议级死锁虚网络与高争用队列锁，将在 [Lecture 15：片上与集群互连网络](../15_interconnects/) 与 [Lecture 16：硬件同步原语与锁实现](../16_synchronization/) 中彻底展开。
