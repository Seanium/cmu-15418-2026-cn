如果说 [Lecture 10](../10_cachecoherence/) 与 [Lecture 11](../11_directorycoherence/) 的缓存一致性协议为多核建立了“单地址”的全局一致视图，[Lecture 16](../16_synchronization/) 与 [Lecture 17](../17_lockfree/) 的同步原语与无锁数据结构是在单地址 `CAS` / `LL-SC` 上手工雕琢高并发逻辑，那么 **Lecture 18（事务内存 Transactional Memory）** 的核心飞跃在于：**将硬件一致性或软件版本控制从单个地址推广到任意多地址读写集合，用声明式的 `atomic` 抽象取代易死锁且不可组合的显式锁**。本精学导读基于 CMU 15-418 Fall 2026 官方讲义，从第一性原理出发，系统穿透事务语义红线、版本与冲突的 $2\times 2$ 设计空间、STM（TL2/TinySTM）的 Opacity 保障、HTM 与 MESI 协议的微架构耦合，以及 Intel TSX 回退锁订阅的严密正确性证明。

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">维度 1 · 声明式抽象与语义红线</div>
    <p>从“怎么做（加解锁）”跃迁到“做什么（声明原子区）”，提供 ACI 语义与模块可组合性；同时厘清 <code>atomic {}</code> 与 <code>lock/unlock</code> 不可互换的隔离性红线。</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">维度 2 · 2×2 核心设计空间</div>
    <p>沿“数据版本管理（Eager Undo-Log vs. Lazy Write-Buffer）”与“冲突检测时机（悲观 vs. 乐观）”展开全局架构版图，并严格证明 EL 组合为何违背隔离性。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">维度 3 · 软件 STM 与 Opacity</div>
    <p>拆解 Sun TL2 的全局版本时钟、分段版本锁表与五步提交协议，证明读时快照校验如何从根源拦截“僵尸事务”触发硬件崩溃，对比 TinySTM 的 ETL 优化。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">维度 4 · 硬件 HTM 与 Intel TSX</div>
    <p>剖析 L1D 缓存 R/W 位、Gang-Clear 与 MESI 监听冲突判定，量化 8 路组相联容量中止公式，严密证明 TSX 快速路径“事务内只读订阅回退锁”不变量。</p>
  </div>
</div>

---

## 一、核心脉络与第一性原理直觉

### 1.1 系统栈定位：从单地址一致性到多地址集合原子性

在 CMU 15-418 模块 II（缓存一致性、互连与同步）的知识图谱中，事务内存是承接硬件一致性与高层并发编程的枢纽（Slides 2–9）：

```text
[L10–L12 缓存一致性]  单地址 SWMR 不变量、MESI 状态机、BusRd / BusRdX / BusUpg
         │
         ▼
[L16 硬件同步原语]    Test-and-Set / CAS / LL-SC（单缓存行监听）→ 自旋锁 / 队列锁
         │
         ▼
[L17 细粒度与无锁]    手递手细粒度锁（死锁、不可组合）与无锁 CAS（ABA、内存回收复杂）
         │
         ▼
[L18 事务内存 TM]     任意多地址集合 (Read-Set, Write-Set) 的 ACI 语义：
                      ├─ 软件实现（STM）：编译器插桩 + 全局时钟 + 锁表 + 写缓冲（TL2 / TinySTM）
                      ├─ 硬件实现（HTM）：L1D 推测缓冲 + R/W 位 + MESI 监听冲突中止（TCC / TSX）
                      └─ 混合实现（HyTM）：硬件快速路径 + 软件/锁回退路径保障前向进展
         │
         ▼
[L20 内存一致性模型]  强/弱隔离边界、提交点全局定序与访存重排约束
```

<div class="intuition-box" markdown="1">
<div class="box-label">第一性原理直觉 · 从单地址 LL/SC 到多地址事务内存（Slides 8–9）</div>

硬件早就支持一种“微型单地址事务内存”——**加载链接 / 条件存储**（Load-Linked / Store-Conditional，简称 **LL/SC**，如 ARM 的 `LDREX` / `STREX`）：

1. 核心执行 `LL(x)` 时，缓存控制器在本地记下对地址 `x` 所在缓存行的**监听预约**（Reservation）；
2. 在随后的计算期间，本地缓存持续借助一致性协议监听总线或目录；一旦其他核心对 `x` 发起独占写请求使该缓存行失效（或发生上下文切换），预约标志立刻被硬件清零；
3. 核心执行 `SC(x, val)` 时，只有预约仍有效才原子提交写入并返回成功，否则失败重试。

**事务内存（TM）做的事情在概念上完全同构，只是把“单地址预约”扩展为“多地址读写集合预约”**：一个事务包含读集合 $R = \{X, Y, Z\}$ 与写集合 $W = \{A, X\}$（Slide 8），系统保证这组读写要么在某个全局串行点上**全部同时对外可见**，要么在冲突或异常时**全部蒸发如同从未发生**。
</div>

### 1.2 为什么需要事务内存？性能、故障与组合性的三重困局

显式锁在多核并发工程中长期面临一个结构性矛盾：粗粒度锁简单但扼杀扩展性，细粒度锁快但极难写对且无法模块化组合。讲义用**银行账户操作**、**双线程树更新**（Slides 11–21）与 **Java HashMap**（Slides 63–67）三个递进案例彻底暴露了锁的三大硬伤：

1. **保守互斥扼杀读-读并发与非冲突并发（Tree & HashMap）**：
   - 在树节点更新（Slides 11–17）中，线程 A 欲修改节点 3，线程 B 欲修改节点 4，两者必须共同遍历前缀路径 $1 \to 2$。采用**手递手细粒度锁**（Hand-over-Hand Locking）时，即便节点 1 和 2 仅被只读访问，A 对节点 1、2 持有的互斥锁仍会阻塞 B 向下遍历，把本可并行的两个叶节点更新强行串行化。
   - 在 Java `HashMap`（Slides 63–67）中，`synchronized(myHashMap)` 粗粒度锁让所有并发 `get()` 排队；改为每桶一把细粒度锁虽缓解争用，却在无竞争时也强加锁开销，且跨桶扩容（Resize）逻辑极度复杂。
   - 事务内存采用**乐观并发**（Optimistic Concurrency）：仅根据动态触碰的读集 $R$ 与写集 $W$ 判断真实数据冲突。对于树更新，$T_A$ 的集合为 $R_A=\{1,2,3\},\, W_A=\{3\}$，$T_B$ 的集合为 $R_B=\{1,2,4\},\, W_B=\{4\}$；两者共享读取的 $\{1,2\}$ 没有任何写交集，因此**零阻塞完全并发**！只有当双方均修改节点 3（$W_A \cap W_B = \{3\}$，Slide 21）时，系统才自动将两者串行化。Slide 22 的实测曲线表明：在 1–16 核的平衡树与哈希表负载下，粗粒度锁随核数增加执行时间不降反升，而硬件事务内存 **Stanford TCC** 以接近粗粒度锁的编程简洁度，取得了媲美甚至超越专家级细粒度锁的扩展性。
2. **故障原子性缺失（Failure Atomicity，Slides 23–24）**：
   - 在锁保护的 `transfer(A, B, amount)` 中，若 `withdraw(A, amount)` 之后、`deposit(B, amount)` 之前抛出异常，程序员必须手写脆弱的 `try/catch` 逐案回滚；任何漏捕获的异常都可能既泄露“钱已扣但未到账”的中间脏态，又因未执行 `unlock()` 而永久死锁全系统。
   - 在 `atomic { withdraw(A, amount); deposit(B, amount); }` 中，运行时或硬件接管异常：未处理的异常直接触发事务中止（Abort），所有已写入内存的修改自动撤销，绝不遗留半成品状态或“孤儿锁”。
3. **锁的不可组合性（Non-Composability，Slides 25–26）**：
   - 假设 `withdraw` 与 `deposit` 各自线程安全，高层业务希望原子组合 `transfer(A, B, amount)`。若简单嵌套 `synchronized(A) { synchronized(B) { ... } }`，则线程 0 执行 `transfer(x, y, 100)` 与线程 1 执行 `transfer(y, x, 100)` 立刻形成经典 AB-BA 循环等待**死锁**；若强行要求全系统按地址排序加锁（Global Lock Ordering），调用者就必须窥探所有底层模块的内部锁实现，彻底摧毁软件封装性。正如课件中 Kayvon 的名言：程序员被夹在“多加一把锁导致死锁/低性能”和“极难实现的全局锁协议”之间。
   - 事务在理论上天然支持**扁平嵌套可组合性**（Flat Nesting）：`transfer` 中的外层 `atomic` 自动吞并内部 `withdraw` 与 `deposit` 的原子边界。当 `transfer(x, y)` 与 `transfer(y, x)` 并发冲突时，系统中止并重试其中一方完成串行化；而互不相交的 `transfer(A, B)` 与 `transfer(C, D)` 则自动全速并发。

![Slide 27：事务内存的四大核心承诺——如粗粒度锁般易用的声明式原语、媲美细粒度锁的并发性能与跨核数性能可移植性、自动故障原子性恢复，以及安全可扩展的软件模块可组合性](/assets/images/18_transactionalmem_s27.png)

> **生产力论点与性能可移植性（Slide 27）**：面向 4 核调优的细粒度锁方案迁移到 64 核时往往因锁粒度过粗或锁表争用而失效；事务内存的核心价值主张是“用 10% 的开发时间，换取专家级细粒度锁 90% 的并行性能”，并且把锁粒度调优的负担从程序员转移给底层硬件与运行时系统。

### 1.3 语义红线：为什么 `atomic { }` 绝不等价于 `lock() + unlock()`

这是 CMU 15-418 考试与面试中最高频的概念陷阱（Slides 6、28–30）。两者本质上处于不同的抽象层次：

| 对比维度 | 声明式 `atomic { ... }` | 命令式 `lock(L) ... unlock(L)` |
| :--- | :--- | :--- |
| **抽象层级** | **声明式**（Declarative）：说明**要达成什么语义**（原子性、隔离性、可串行化），不规定底层实现 | **命令式**（Imperative）：指定**如何控制执行流**（阻塞等待获取互斥令牌），本身不绑定特定数据 |
| **孤立语义保障** | 强加**严格隔离性**（Isolation）：事务提交前，其全部写入对所有其他线程绝对不可见 | 仅保证持有**同一把锁**的临界区互斥；持有不同锁的线程可自由观测彼此的中间写入 |
| **用途边界** | 仅适用于要求原子与隔离的状态转换；**无法替代所有锁的用途** | 既可用于实现互斥原子性，也可用于线程间条件握手、屏障等**非隔离通信协议** |

<div class="callout" markdown="1">
<strong>核心语义判据（ACI vs. ACID，Slide 32）</strong>：数据库事务满足 ACID（Atomicity, Consistency, Isolation, Durability），而面向易失主存的事务内存（TM）提供的是 <strong>ACI</strong>——① <strong>原子性</strong>（All-or-Nothing：提交则全生效，中止则全回滚）；② <strong>隔离性</strong>（未提交写对外不可见）；③ <strong>可串行化 / 一致性</strong>（所有提交事务等价于某个全局单一串行顺序，但<strong>不保证</strong>具体谁先谁后）。由于主存断电即失，标准 TM <strong>不要求持久性</strong>（Durability）。
</div>

下面两段源自 Slides 29–30 的极简代码，精准划出了使用 `atomic` 的两条红线：

```cpp
// 【红线一 · Slide 29】禁止在两个独立 atomic 块之间做交叉自旋通信！
// 使用两把不同锁（lock1 ≠ lock2）时：正常通过（不满足隔离性，flag 写入立刻对外可见）
// 替换为 atomic { } 时：100% 必然死锁！
// 根因：严格隔离性保证 T1 提交前 flagA=true 对 T2 不可见，T2 提交前 flagB=true 对 T1 不可见。
// Thread 1                          // Thread 2
atomic {                             atomic {
    flagA = true;                        flagB = true;
    while (flagB == 0) { /* spin */ }    while (flagA == 0) { /* spin */ }
}                                    }

// 【红线二 · Slide 30】atomic 消除底层数据竞争，但不自动消除高层逻辑原子性违背！
// 程序员误将逻辑上不可分割的“赋值 + 解引用”拆成了两个独立 atomic 块：
// Thread 1                          // Thread 2
atomic { ptr = A; }                  atomic { ptr = NULL; }
// <-- Thread 2 可在此间隙合法提交 ptr = NULL！
atomic { B = ptr->field; }           // 解引用空指针崩溃（Atomicity Violation）
```

---

## 二、事务内存的 2×2 核心设计空间与时序博弈

要同时交付原子性与隔离性而不扼杀并发，任何 TM 实现（无论软件 STM、硬件 HTM 还是混合 HyTM）都必须正交回答两个核心机制问题（Slide 33），并选定一个追踪粒度：
1. **数据版本管理**（Data Versioning）：如何同时维护“已提交旧值”与“未提交新值”，从而在需要时能够安全中止（**Allows abort**）；
2. **冲突检测与裁决**（Conflict Detection & Resolution）：何时判定并发事务的读写集合存在冲突，以及由谁中止或停顿（**When to abort**）；
3. **冲突检测粒度**（Detection Granularity）：以对象、缓存行还是机器字为单位追踪集合。

### 2.1 数据版本管理：Eager Undo-Log 与 Lazy Write-Buffer

![Slide 37：数据版本管理的两种范式权衡——Eager Versioning（Undo-Log 原位覆写）押注事务大多成功，换取极速提交但付出慢速中止与容错风险；Lazy Versioning（Write-Buffer 延迟写回）推迟覆写直至提交，换取极速中止与洁净内存但增加提交刷写成本](/assets/images/18_transactionalmem_s37.png)

对照 Slides 35–37 的执行流（初始共享内存 `X: 10`，事务执行 `Write X <- 15`），两种版本管理范式的内存状态演进截然相反：

```text
【Eager Versioning（急切版本 / Undo-Log）】  哲学：赌不冲突，立刻原位写，出事再撤销
  Begin:   Mem[X]=10 | UndoLog={}
  Write:   Mem[X]=15 | UndoLog={X:10}      <-- 每次写需额外记 Undo-Log，且主存立刻含未提交新值
  Commit:  Mem[X]=15 | UndoLog=丢弃         <-- 极快！数据已在原位，只需清空日志
  Abort:   Mem[X]=10 | UndoLog=回放恢复     <-- 较慢！必须按逆序逐条回放日志恢复原值

【Lazy Versioning（惰性版本 / Write-Buffer）】哲学：不提交绝不脏主存，提交时统一落盘
  Begin:   Mem[X]=10 | WriteBuf={}
  Write:   Mem[X]=10 | WriteBuf={X:15}     <-- 主存保持洁净；但事务内后续读 X 必须先查 WriteBuf
  Commit:  Mem[X]=15 | WriteBuf=刷回清空    <-- 较慢！必须将 WriteBuf 批量刷入共享内存
  Abort:   Mem[X]=10 | WriteBuf=直接丢弃    <-- 极快！单步清空缓冲，共享内存零污染
```

| 工程权衡维度 | Eager Versioning（Undo-Log） | Lazy Versioning（Write-Buffer） |
| :--- | :--- | :--- |
| **事务内读操作** | 直接读共享内存原位，**无写缓冲查找开销** | 必须先查私有写缓冲保证 Read-Your-Own-Writes（RYOW） |
| **事务内写操作** | 两次写开销（写 Undo-Log + 写主存） | 仅写私有写缓冲（一次写） |
| **提交路径（Commit）** | **极快**：丢弃日志、释放排他权限即可 | **较慢**：需批量将写缓冲数据刷回共享内存或转正缓存行 |
| **中止路径（Abort）** | **较慢**：需顺序/逆序回放 Undo-Log 恢复主存 | **极快**：直接清空缓冲或硬件单周期无效化推测行 |
| **故障容错（Fault Tolerance）** | **脆弱**：若线程在事务中途崩溃，脏数据已留在主存，必须由外部恢复器接管回放日志 | **健壮**：线程崩溃时共享主存毫发无损，天然无残留脏态 |

### 2.2 冲突检测策略与粒度权衡：悲观 vs. 乐观的四种经典交错

对任意两个并发在途事务 $T_A$ 与 $T_B$，记其读集合为 $R_A, R_B$、写集合为 $W_A, W_B$，则两者存在真实数据冲突的充要条件为：

$$\text{Conflict}(T_A, T_B) \iff \underbrace{(R_A \cap W_B \neq \emptyset)}_{\text{W-R 冲突}} \;\lor\; \underbrace{(W_A \cap R_B \neq \emptyset)}_{\text{R-W 冲突}} \;\lor\; \underbrace{(W_A \cap W_B \neq \emptyset)}_{\text{W-W 冲突}}$$

只要上述三项交集全部为空——哪怕读-读交集 $R_A \cap R_B \neq \emptyset$——两事务就绝对无冲突，可全速并行。围绕“何时求交集”，设计分为**悲观检测**（Pessimistic / Eager，每次 Load/Store 实时检测）与**乐观检测**（Optimistic / Lazy，推迟至 Commit 时统一校验）。

![Slide 40：悲观冲突检测在激进“写者优先”争用管理器下的四种经典时序——Case 1 读写集不交双双成功；Case 2 读者早检测并停顿避免浪费；Case 3 后发写者强行中止读者；Case 4 双写者反复互杀形成无进展活锁](/assets/images/18_transactionalmem_s40.png)

将 Slide 40（悲观检测，写者优先争用管理器）与 Slide 42（乐观检测，提交者优先）的四种标准交错逐一并排剖析，能看清两者在**浪费计算量**、**并发度**与**前向进展**（Forward Progress）上的深层博弈：

| 场景编号 | 并发访问时序 | 悲观检测（写者优先，Slide 40） | 乐观检测（提交者优先，Slide 42） | 架构权衡本质 |
| :--- | :--- | :--- | :--- | :--- |
| **Case 1** | $T_0$: `rd A, wr C`<br>$T_1$: `wr B` | 每次访存校验通过，双双提交 | 提交时批量校验通过，双双提交 | 悲观产生细粒度高频检测（在关键路径上）；乐观将通信合并为提交期批量校验 |
| **Case 2** | $T_0$: `wr A`<br>$T_1$: `rd A` | $T_1$ 执行 `rd A` 时立刻检测到与 $T_0$ 写集冲突并 **Stall**，等 $T_0$ 提交后继续读并提交 | $T_1$ 毫不知情地继续执行完剩余代码；$T_0$ 提交后，$T_1$ 提交校验失败 **Abort 重试** | **悲观完胜**：将昂贵的中止与无效计算转化为短暂 Stall，减少做无用功 |
| **Case 3** | $T_0$: `rd A`<br>$T_1$: `wr A` | $T_1$ 写 `A` 触发 W-R 冲突，强行 **Abort 重启 $T_0$**（$T_0$ 重启后再读 `A` 还会退化为 Case 2 Stall） | $T_1$ 写入私有写缓冲不惊动 $T_0$；只要 $T_0$ 先到达提交点，**$T_0$ 与 $T_1$ 均零中止一次成功** | **乐观完胜**：存在合法串行顺序 $T_0 \to T_1$，乐观检测精准释放了这一隐藏并发度 |
| **Case 4** | $T_0$: `wr A`<br>$T_1$: `wr A` | $T_1$ 写 `A` 杀死 $T_0$；$T_0$ 重启写 `A` 又杀死 $T_1$；双方无限互杀陷入 **Livelock（零进展）** | 无论谁先到达提交点都将胜出提交，另一方重启并随后提交，**天然保证 Forward Progress** | 悲观必须引入智能**争用管理器**（如时间戳老事务优先、指数退避）防活锁；乐观虽无活锁但仍可能饿死长事务（Fairness 问题） |

**冲突检测粒度的三重折中（Slide 44）**：
- **对象粒度**（Object Granularity，常见于纯软件 STM）：元数据时空开销最小，最贴近程序员逻辑视图；但在大对象或数组上会引发严重的**伪共享**（False Sharing，两线程改数组不同下标却被判冲突）。
- **机器字粒度**（Word Granularity）：几乎彻底消除伪共享；但每个字都需维护 `R/W` 位或锁表槽位，元数据与校验开销急剧膨胀。
- **缓存行粒度**（Cache-Line Granularity）：软硬件之间的经典甜点（天然复用 CPU 64 B 缓存行与 MESI 一致性标签），折中了元数据面积与伪共享概率。
- **混合粒度**（Mixed Granularity）：对数组采用字粒度、对常规结构体采用对象粒度，兼顾两者优势。

### 2.3 完整 2×2 系统分类矩阵与“EL 型不可行”形式化证明

将版本管理与冲突检测两个维度交叉，即可得到 Slide 45 涵盖学术界与工业界全部代表系统的 $2\times 2$ 全景矩阵：

| 版本管理 \ 冲突检测 | 悲观 / 急切检测（Pessimistic / Eager）<br>每次 Load/Store 实时检测 | 乐观 / 惰性检测（Optimistic / Lazy）<br>推迟至 Commit 统一验证 |
| :--- | :--- | :--- |
| **急切版本管理**<br>（Eager / Undo-Log） | **✅ 工程可行（EE 型）**<br>• **HTM**：Wisconsin **LogTM**<br>• **STM**：**Intel STM**（Eager 写透模式）<br>• 提交极快、中止回放 Undo-Log；写入前必须抢占排他所有权，需争用管理器防活锁 | **❌ 工程不可行（EL 型 · Not Practical）**<br>• **原因**：原位覆写与延迟检测存在根本语义悖论——未提交新值在提交前即已暴露在共享主存，必然引发**脏读**与**级联中止**，彻底撕毁隔离性（证明见下） |
| **惰性版本管理**<br>（Lazy / Write-Buffer） | **✅ 工程可行（LE 型）**<br>• **HTM**：MIT **LTM**、Intel **VTM**<br>• **STM 混合变体**（写悲观 + 读乐观）：MS **OSTM**、**TinySTM**（ETL-WB）<br>• 中止极快，同时借写悲观提前发现写冲突、避免写缓冲白做功 | **✅ 工程可行（LL 型）**<br>• **HTM**：Stanford **TCC**（及第 4 节教学模型）<br>• **STM**：Sun **TL2**<br>• 中止极快、天然保证无活锁前向进展，并支持 Case 3 读先于写无中止并发 |

<div class="intuition-box" markdown="1">
<div class="box-label">严密证明 · 为什么 Eager Versioning + Lazy Detection（EL 型）在工程上不可行？</div>

**反证构造**：设共享内存变量 $X = 0,\, Y = 0$，全局程序不变式为 $X = Y$。考察如下并发交错：

1. $T_1$ 执行 `X = 1`：由于采用 **Eager Versioning**，共享内存原位立刻被改写为 $X = 1$（旧值 `0` 记入 $T_1$ 的 Undo-Log）；又由于采用 **Lazy Detection**，$T_1$ 在提交前**不获取排他锁，也不阻止其他事务读取 $X$**。
2. $T_2$ 执行 `a = X; b = Y; if (a != b) crash();`：$T_2$ 直接从共享内存读到未提交的新值 $a = 1$ 与旧值 $b = 0$。不仅 $T_2$ 会立刻观测到破坏不变式的非法状态 $(1, 0)$ 并可能触发不可逆异常，更致命的是——若 $T_2$ 抢在 $T_1$ 之前到达提交点，Lazy 检测尚未收到 $T_1$ 的提交宣告，$T_2$ 甚至会**携带基于脏数据算出的错误结果成功提交**！
3. 随后 $T_1$ 因故中止并回放 Undo-Log 将 $X$ 恢复为 $0$。此时 $T_2$ 消费了一个**在全局历史中从未提交过的幽灵值**，构成教科书级的**脏读**（Dirty Read）与**级联中止**（Cascading Abort），隔离性与原子性全线崩塌。

**结论**：凡采用 Eager 原位覆写，写入动作本身就必须配对 **Eager（悲观）冲突检测 / 排他所有权获取**，把未提交的脏原位严密隔绝在所有其他并发事务的视野之外。
</div>

---

## 三、软件事务内存（STM）核心架构与 Opacity 不变量

在缺乏专用硬件支持或事务体量超过硬件缓冲容量的场景下，**软件事务内存**（STM）依靠编译器插桩——将 `atomic { }` 内的所有共享内存 Load/Store 改写为运行时函数 `tx_read(addr)` 与 `tx_write(addr, val)`——在通用多核 CPU 上实现完整事务语义。工业与学术界最具代表性的两座里程碑是 **Sun TL2**（Transactional Locking II，Slide 45）与 **TinySTM**。

### 3.1 Sun TL2 微架构与五步提交协议剖析

TL2 属于经典的 **LL 型**（Lazy Write-Buffer + Optimistic Detection），其精妙之处在于仅用**一个全局原子版本号**与**一张分段版本锁表**，就同时解决了传统 STM 的逐字重验开销与“僵尸事务崩溃”难题：

```text
                +-------------------------------------------+
                |     Global Version Clock (GVC = 42)       |  <-- 全局单调递增原子时钟
                +-------------------------------------------+
                                     │
    +--------------------------------+--------------------------------+
    │   Striped Versioned Write-Lock Table  (idx = hash(Addr) % M)    │
    +-------+----------------+-------+----------------+---------------+
    | idx 0 | [L=0 | v=18]   | idx 1 | [L=1 | owner]  | idx 2 | [L=0 | v=41] | ...
    +-------+----------------+-------+----------------+---------------+
                 ▲                                         ▲
                 │ (1) tx_read(X): 无锁校验 L==0 && v<=rv  │ (3) tx_commit: 锁写集 →
                 │                                         │     wv = FAA(GVC)+1 → 复验读集
    +------------+-----------------------------------------+----------+
    |               Thread-Local Transaction Descriptor               |
    |  rv = 42  (本事务起始全局快照版本号)                               |
    |  Read-Set:     [ &X, &Z ]                                       |
    |  Write-Buffer: [ (&Y, new_Y), (&X, new_X) ]  (Lazy 私有写缓冲)   |
    +-----------------------------------------------------------------+
```

设锁表每个 64 位槽位的最低位为写锁位 `L`（`0` 空闲，`1` 被占），高 63 位在 `L=0` 时记录该条纹最近一次提交的写版本号 `v`：

1. **事务开始（`tx_begin`）**：原子读取全局时钟作为本事务的一致性快照边界 $\text{rv} \leftarrow \text{GVC}$。
2. **事务读取（`tx_read(addr)`）**：
   - **Step 1（RYOW 查写缓冲）**：先查线程私有 `Write-Buffer`；若命中，直接返回本事务最新缓冲值。
   - **Step 2（无锁前后双重校验，Post-Validation）**：
     ```cpp
     uint64_t lk1 = LockTable[stripe(addr)].load(std::memory_order_acquire);
     Word     val = *addr;  // 读取共享内存
     uint64_t lk2 = LockTable[stripe(addr)].load(std::memory_order_acquire);
     // Opacity 核心校验：读前后锁状态未变、未被占用、且版本不晚于事务起始快照 rv
     if (lk1 != lk2 || is_locked(lk1) || version(lk1) > rv) {
         tx_abort();
     }
     read_set.append(addr);
     return val;
     ```
3. **事务写入（`tx_write(addr, val)`）**：仅向私有 `Write-Buffer` 追加 `(addr, val)`，不碰主存、不加锁。
4. **事务提交（`tx_commit`）**：
   - **只读快速通道**：若 `Write-Buffer` 为空，由于每笔 `tx_read` 已经验证了快照一致性 $\le \text{rv}$，**直接零锁、零时钟递增返回成功**！
   - **Step A（锁写集）**：按确定序（或非阻塞 `try_lock`）获取 `Write-Buffer` 所有目标条纹的写锁 `L=1`；任意失败则释放已获锁并中止。
   - **Step B（申请写版本号）**：原子递增全局时钟 $\text{wv} \leftarrow \text{FetchAndAdd}(\text{GVC}, 1) + 1$。
   - **Step C（复验读集）**：若 $\text{wv} = \text{rv} + 1$，说明在本事务执行期间全系统没有任何其他写事务提交过，**跳过整个读集复验（Fast Path）**；否则遍历 `Read-Set`，逐条确认每个地址未被他人加锁且版本号 $\le \text{rv}$，任意失败则解锁并中止。
   - **Step D（回写并释放）**：将 `Write-Buffer` 中的新值依次写入共享内存，最后将对应锁槽位原子改写为 `(L=0, v=wv)` 释放锁并公布新版本。

### 3.2 Opacity 数学保障：如何拦截“僵尸事务”引发的硬件崩溃

如果没有 TL2 在单次 `tx_read` 中强制校验 `version(lk) <= rv`，纯乐观 STM 会面临致命的**僵尸事务**（Zombie Transaction）漏洞：

假设共享变量 `a = 10, b = 10`（维持不变式 `a == b`），线程 $T_1$ 执行 `atomic { a = 20; b = 20; }`，线程 $T_2$ 执行：
```cpp
atomic {
    int x = a;
    int y = b;
    int r = 100 / (10 - (y - x));   // 不变式 a==b 下分母恒为 10，绝不应除零！
}
```
若 STM 拖到 `tx_commit` 才校验读集：$T_2$ 先读到旧值 `x = 10`；接着 $T_1$ 完整提交 `a = 20, b = 20`；随后 $T_2$ 读到新值 `y = 20`。虽然 $T_2$ 注定在提交时会失败中止，但在到达 `tx_commit` 之前，CPU 就执行了 `100 / (10 - (20 - 10)) = 100 / 0`，直接触发硬件 **`SIGFPE` 除零异常**（或解引用被并发释放的悬空指针触发 **`SIGSEGV`**）杀死整个进程！

TL2 的 `v <= rv` 检查在数学上严格建立了 **Opacity**（不透明性）不变量：**连最终会中止的事务，在其存活的每一条指令上看到的都必然是一个全局一致的历史快照**。在上面交错中，$T_1$ 提交后把 `v(b)` 推进至 `rv + 1`，$T_2$ 在 `tx_read(&b)` 返回之前就会发现 `v(b) > rv` 并立即中止，除法指令根本没有机会执行。

### 3.3 TinySTM 对比与 STM 的物理性能天花板

在 TL2 之后，**TinySTM** 探索了写悲观（Encounter-Time Locking，ETL）与快照扩展优化，成为现代 STM 评测的黄金基准：

| 对比维度 | Sun TL2（CTL-WB） | TinySTM（默认 ETL-WB 模式） |
| :--- | :--- | :--- |
| **写锁获取时机** | **Commit-Time Locking（CTL，写乐观）**：提交阶段统一抢写锁 | **Encounter-Time Locking（ETL，写悲观）**：执行 `tx_write` 时立即尝试抢占写锁 |
| **RYOW 查找开销** | 每次 `tx_read` 必须检索本地哈希写缓冲 | 锁表槽位在 `L=1` 时直接指向本事务写日志槽位，**免去哈希查找写缓冲** |
| **应对 `v > rv` 策略** | 直接中止重试 | **Snapshot Extension**：尝试将 `rv` 前推至当前 `GVC` 并复验已有读集；若读集均未改写，**免除中止继续执行** |
| **固有软肋** | 写密集时 `GVC` 的 `FetchAndAdd` 引发全核缓存行乒乓；写冲突发现晚 | 未提交的短命写事务提前锁住条纹，可能阻塞并发读者 |

即便经过 TL2 与 TinySTM 的极致软件优化，纯 STM 仍撞上了两道无法逾越的物理墙：
1. **单线程插桩开销**：每条普通内存 Load/Store 膨胀为函数调用、锁表哈希、日志写入与屏障指令，单线程延迟通常是原生访存的 $2\times \sim 5\times$；
2. **元数据争用与伪共享**：全局时钟 `GVC` 在高频小事务写入下退化为全核争抢的单一热点缓存行，而锁表哈希映射不可避免地引入哈希冲突型伪共享。

要彻底抹平软件插桩墙，就必须把版本缓冲与冲突监听下沉到处理器硅片内部——即**硬件事务内存**（HTM）。

---

## 四、硬件事务内存（HTM）微架构与 MESI 深度耦合

HTM 的核心思想极其优雅（Slide 46）：**多核处理器原本就自带两件现成法宝——核心私有的 L1 数据缓存（天然充当高速写缓冲）和跨核缓存一致性协议（天然在全系统广播/定向探测地址冲突）**。HTM 只需在核心与 L1D 上增添极少量状态位，即可让无冲突事务以近乎零插桩的原生硬件速度运行。

### 4.1 处理器核与 L1D 缓存扩展：Shadow Registers、R/W 位与 Gang-Clear

![Slide 47：HTM 缓存行微架构扩展——在 MESI 状态位与 Tag 之外，为每个字（或整条缓存行）增加 R/W 事务集合标记位，并在提交或中止时由 Gang-Clear 电路单周期批量清零；底部列出基于一致性请求的 R-W、W-R 与 W-W 三类硬件冲突判定规则](/assets/images/18_transactionalmem_s47.png)

综合 Slides 46–50，支持 Lazy-Optimistic HTM 的处理器核心新增三块微架构部件：
1. **影子寄存器检查点**（Shadow Register Checkpoint）：执行 `Xbegin` 时单周期拍下架构寄存器（`RIP`、`RSP`、通用寄存器与标志位）的硬件快照（现代乱序 CPU 原本就有支持分支误预测回滚的寄存器重命名表机制，可直接复用）；
2. **TM 控制状态寄存器**（TM State Regs）：记录当前是否处于事务态（`TX_ACTIVE`）、嵌套深度（`NEST_DEPTH`）、中止回退入口（`FALLBACK_RIP`）以及中止原因码（`ABORT_CODE`）；
3. **L1D 缓存行 `R` / `W` 标记位与 Gang-Clear 复位线**：

```text
+-----------------------------------------------------------------------------+
|                            CPU Core Microarchitecture                       |
|  +---------------------------+     +-------------------------------------+  |
|  | Architectural Registers   |====>| Shadow Register Checkpoint (Backup) |  |
|  | (RIP, RSP, RAX..R15, ...) |     | [Xbegin 快照 / Abort 单周期恢复]      |  |
|  +---------------------------+     +-------------------------------------+  |
|  +-----------------------------------------------------------------------+  |
|  | TM State Regs: [TX_ACTIVE] [NEST_DEPTH] [FALLBACK_RIP] [ABORT_CODE]   |  |
|  +-----------------------------------------------------------------------+  |
+=============================================================================+
|                      Private L1 Data Cache (Speculative Buffer)             |
|                                                                             |
|  Set  Way | MESI |   Tag   | R | W |  Word 0  |  Word 1  |  ...  | Word 7   |
|  ---------+------+---------+---+---+----------+----------+-------+--------- |
|   0    0  |  S   | 0x10A4  | 1 | 0 |  A = 33  |   ...    |  ...  |   ...    |
|   0    1  |  S   | 0x20B8  | 1 | 0 |  B = 12  |   ...    |  ...  |   ...    |
|   3    2  |  M*  | 0x30C0  | 0 | 1 |  C = 5   | (推测脏值，暂留本地不写回)   |
|  ---------+------+---------+---+---+----------+----------+-------+--------- |
|           ▲                 ▲   ▲                                           |
|           │                 └───┴── Gang-Clear 硬件复位线（单周期批量清零）   |
|           └───────────────────────► [Snooping / Directory Coherence Bus]    |
+=============================================================================+
```

> **颗粒度对比（Slide 47）**：Slide 47 示意图展示的是**字粒度**（每 Word 一对 `R/W` 位），可以避免同行不同字的伪共享中止，但硬件元数据面积开销高（64 B 缓存行需 16 组 `R/W` 位）；商用芯片（如 Intel TSX）采用更经济的**缓存行粒度**（每 64 B 行仅 1 组 `R/W` 位），但这要求软件程序员格外留意避免同一缓存行上的伪共享冲突。另外，若硬件实现采用 Eager 版本管理（如 LogTM），每次写除了更新缓存行外，还必须付出第二次缓存写来记录 Undo-Log（Slide 47）。

### 4.2 基于 MESI 一致性监听的冲突判定与两阶段提交走查

当核心处于事务态（`TX_ACTIVE = 1`），L1D 监听控制器将外部发来的总线/目录一致性请求与本地缓存行的 `R`、`W` 位做纯组合逻辑比对：

| 本地命中行的 TM 标记 | 收到远端 `BusRd`（共享读请求） | 收到远端 `BusRdX` / `BusUpg`（独占写请求） |
| :--- | :--- | :--- |
| **`R=0, W=0`**（非事务普通行） | 正常 MESI 降级（`M/E -> S`），**无冲突** | 正常 MESI 失效（`-> I`），**无冲突** |
| **`R=1, W=0`**（仅在读集） | 保持 `S` 态与 `R=1`，**无冲突**（零开销读-读并发！） | **W-R 冲突！** 远端将改写本地已读数据 $\implies$ **触发本地事务 Abort**（或在悲观 HTM 中 NACK 远端） |
| **`R=0, W=1`** 或 **`R=1, W=1`**（在写集） | **R-W 冲突！** 绝不可将未提交推测脏值转发给远端 $\implies$ **触发 Abort**（或 NACK 远端） | **W-W 冲突！** 双方并发修改同行 $\implies$ **触发 Abort**（本地推测脏行直接置 `I` 丢弃） |

以 Slides 50–55 展示的 **Lazy-Optimistic HTM** 执行序列 `Xbegin -> Load A -> Load B -> Store C <= 5 -> Xcommit` 为例，逐拍追踪硬件动作（假设初始缓存中已有 `C = 9`，`V=1, R=0, W=0`）：

1. **`Xbegin`（Slide 50）**：初始化 TM 状态寄存器，拍下寄存器检查点，全缓存 `R/W` 位清零。
2. **`Load A` 与 `Load B`（Slides 51–52）**：若缺失则发普通 `BusRd` 取回（如 `A = 33`、`B = ...`），将对应行的 `R` 位置为 `1`、`W` 保持 `0`。
3. **`Store C <= 5`（Slide 53）**：**关键细节！** 在 Lazy-Optimistic HTM 中，此刻**不发 `BusRdX` 获取独占权**，仅在本地 L1D 中缓冲推测新值 `C = 5`，并将 `C` 行的 `W` 位置 `1`（旧值已在主存/其他核缓存中保留；若 `C` 在进入事务前原本就是本地 `M` 态脏行，硬件需先将其写回 L2/主存以保底旧值，再覆写推测新值）。
4. **正常提交 `Xcommit`（Slide 54，快速两阶段提交）**：
   - **Phase 1（Validate 验证）**：对所有 `W=1` 的写集缓存行发出独占请求 **`upgradeX C`**（即 `BusRdX`/`BusUpg`），获取 `M` 态并借此向全系统宣告自己提交、打断任何读或写了 `C` 的并发事务。
   - **Phase 2（Commit 转正）**：一旦全部写集均拿到独占权，拉高硬件 **Gang-Clear 线单周期清空所有 `R` 位与 `W` 位**！瞬间，原本被隔离的 `W=1` 推测行无缝转正为普通 MESI `M` 态脏行，从此对全系统原子可见，且无需立刻刷回 DRAM！
5. **外部冲突中止（Slide 55）**：假设在本地调用 `Xcommit` 前，远端核心提交了一个事务，相继发出 `upgradeX D` 与 `upgradeX A`：
   - 监听 `upgradeX D`：本地缓存未命中或 `R=W=0` $\implies$ 无冲突（✓）；
   - 监听 `upgradeX A`：命中本地 `A` 且 `R=1` $\implies$ **W-R 冲突（✗）！** 硬件三步单周期回滚：① 将所有 `W=1` 的推测行（如 `C = 5`）批量置为 **`Invalid`（`V=0`）** 彻底丢弃；② Gang-Clear 清零全部 `R/W` 位；③ 恢复影子寄存器快照并跳转回退入口！

### 4.3 商用 Best-Effort HTM 边界与硬件非冲突中止量化模型

上述教学模型之所以能“单周期提交/中止”，依赖一个苛刻前提：**整个事务的读写集合能完全装进核心私有的硬件缓存中**。如果在硅片上试图支持“无限大、永不因容量中止”的**无界 HTM**（Unbounded HTM，如将溢出推测数据虚拟化到主存页表），硬件复杂度、验证成本与关键路径延迟会彻底失控。

因此，所有商用处理器——包括 **Intel TSX**（Haswell 引入 RTM，2014 年因勘误表 Bug 被禁用后于 Broadwell 修复，Slide 56）、**IBM Power8 HTM** 与 **ARM TME**——清一色选择了**尽力而为型 HTM**（Best-Effort HTM）：**硬件严守原子性与隔离性，但绝不承诺任何事务必然提交！**

除了真实数据冲突，以下三类**非冲突中止**（Non-Conflict Aborts）随时可能强制终止硬件事务：

1. **L1D 容量与组相联冲突逐出（Capacity & Set-Associativity Overflow）**：
   - 硬件绝不能将 `W=1` 的推测脏行逐出（Evict）到共享 L2/L3 或主存（否则脏数据泄露破坏隔离性）；也不能静默丢弃 `R=1` 的读集行（否则丧失一致性监听能力，漏检远端写冲突）。
   - 设私有 L1D 总容量为 $C$、组相联度为 $A$、缓存行大小为 $B$，则单路大小（也是组相联冲突步长）为：
     $$S_{\text{conflict}} = \frac{C}{A}, \qquad N_{\text{sets}} = \frac{C}{A \cdot B}$$
   - **致命推论**：在典型 Intel 处理器（$C = 32\text{ KB},\, A = 8,\, B = 64\text{ B}$）上，$S_{\text{conflict}} = 4096\text{ B}$（恰好等于 1 个标准 4 KB 内存页！）。只要事务访问了超过 $A = 8$ 个相距 $4\text{ KB}$ 整数倍的地址（哪怕总数据量只有 $9 \times 64 = 576\text{ B}$，不到 L1D 容量的 $1.8\%$），第 9 次访存就会撞满同一个缓存组并被迫逐出一行带 `R=1` 或 `W=1` 的行，**在单线程零争用下也能触发 100% 确定性 Capacity Abort**！
2. **操作系统中断、上下文切换与缺页异常（Interrupt / Context Switch / Page Fault）**：
   - 时钟中断、设备 IRQ 或访问尚未映射到物理页帧的虚拟地址（触发 Page Fault）都会使 CPU 陷入内核态（Ring 0）。内核例程既会破坏寄存器，又会冲刷 L1D；且硬件不为每个线程虚拟化保存推测态缓存行，因此一旦发生中断或异常陷入，微架构**无条件中止当前事务**。
3. **不可撤销操作与系统调用（Irrevocable Operations）**：
   - `SYSCALL` / `SYSENTER`、端口 I/O、非缓存内存映射 I/O（Uncacheable MMIO，如向网卡发包）等操作会产生不可物理回滚的外部副作用，微架构译码/执行阶段遇到此类指令即立刻中止。

---

## 五、Intel TSX 实战剖析：回退锁订阅证明与数据结构调优

Intel TSX 提供了受限事务内存（**RTM**，Restricted Transactional Memory）指令集（Slides 56–59）：
- `_xbegin()`：开启硬件事务并指定中止回退路径，语义酷似 C 标准库的 `setjmp`——**一次调用可返回多次**！首次正常进入返回 `_XBEGIN_STARTED`；若后续执行中发生冲突、容量溢出或调用 `_xabort()`，硬件立刻回滚寄存器与 L1D，控制流时光倒流回 `_xbegin()` 返回点，并带回非零的中止原因位掩码（`status`）；
- `_xend()`：尝试提交事务，成功则继续执行，失败则回滚至 `_xbegin()`；
- `_xabort(imm8)`：软件主动中止当前事务，并将 8 位自定义错误码嵌入 `status` 返回。

### 5.1 严密证明：为什么快速路径必须在事务内“只读订阅”回退锁

因为 Best-Effort HTM 不保证前向进展（Slide 57），任何 TSX 代码都必须配套一条基于传统锁的**回退路径**（Fallback Path），并且**回退路径与事务快速路径必须互相感知、严格互斥**。Slides 58–59 给出了标准**锁订阅**（Lock Subscription / Hardware Lock Elision）范式：

```cpp
// 标准 Intel TSX 锁订阅模式（Slides 58–59）
unsigned status = _xbegin();
if (status == _XBEGIN_STARTED) {
    if (_stop_the_world) {      // [关键指令 S] 在事务内只读回退锁标志，将其纳入硬件 Read-Set！
        _xabort(0xFF);          // 若已有线程持有回退锁，立刻主动中止
    }
    /* --- 临界区共享数据读写 (Critical Section) --- */
    _xend();
} else {
    /* --- 非事务回退路径 (Fallback Path) --- */
    lock();
    _stop_the_world = true;     // [关键写操作 W] 发出 BusRdX，硬件同步打断所有在途快速事务！
    /* --- 临界区共享数据读写 (Critical Section) --- */
    _stop_the_world = false;
    unlock();
}
```

<div class="intuition-box" markdown="1">
<div class="box-label">定理与严密证明 · Lock Subscription Invariant（锁订阅不变量）</div>

**定理**：设临界区维护共享不变式 `X == Y`（位于不同缓存行，初始 `0`，临界区执行 `X++; Y++;`）。指令 `S`（`if (_stop_the_world) _xabort(0xFF);`）**必须位于 `_xbegin()` 之后、临界区访存之前，且必须为纯读操作**；删去它或将其移到 `_xbegin()` 之前均会导致隔离性与原子性彻底崩溃。

**1. 反证 A（删去指令 `S`）**：
- $T_1$ 中止并进入回退路径持锁，非事务地执行了 `X++`（此时 `X=1, Y=0`），尚未执行 `Y++`；
- $T_0$ 进入 `_xbegin()`，因不检查锁直接读取 `X=1` 与 `Y=0` 并抢在 $T_1$ 写 `Y` 前调用 `_xend()`。由于 `X` 已写完、`Y` 尚未被 $T_1$ 写，硬件未收到针对 $T_0$ 读集的失效信号，$T_0$ **毫无冲突地提交了非原子脏状态 `(1, 0)`**！

**2. 反证 B（把检查前移至 `_xbegin()` 之前——经典 TOCTOU 竞态）**：
```cpp
// ❌ 致命错误写法：_stop_the_world 未进入硬件 Read-Set！
while (_stop_the_world) { /* spin */ }
if (_xbegin() == _XBEGIN_STARTED) {
    /* 临界区 */
    _xend();
}
```
- $t_1$：$T_0$ 在 `_xbegin()` 之前读到 `_stop_the_world == false`，跳出循环进入 `_xbegin()` 并读入 `Y = 0`（注意：`_stop_the_world` **不在** $T_0$ 的硬件 Read-Set 中！）；
- $t_2$：$T_1$ 进入回退路径获取 `lock()` 并写 `_stop_the_world = true`——因为 `_stop_the_world` 不在 $T_0$ 的 Read-Set 中，该 `BusRdX` **完全不会中止 $T_0$**；
- $t_3$：$T_1$ 非事务写 `X = 1`；$T_0$ 随即读到 `X = 1` 并抢先 `_xend()` 提交，再次观测到撕裂态 `(X=1, Y=0)`！

**3. 正确性完备证明**：当指令 `S` 位于事务内部时，对任意并发回退线程 $T_1$ 仅有两种互斥时序：
- 若 $T_0$ 执行 `S` 时 $T_1$ 已持锁（`_stop_the_world == true`），$T_0$ 立即 `_xabort(0xFF)`，杜绝并发；
- 若 $T_0$ 执行 `S` 时无人持锁（`_stop_the_world == false`），硬件将 `_stop_the_world` 所在缓存行标为 **`R=1, W=0`**（保持 MESI **`S` 共享态**）。此后在 $T_0$ 调用 `_xend()` 前的任何瞬间，只要 $T_1$ 进入回退路径执行 `_stop_the_world = true`，处理器必然广播/发送独占 `BusRdX`，由 MESI 硬件**同步击中 $T_0$ 的 `R=1` 标记并强制中止 $T_0$**！

**4. 为何必须“只读”锁而绝不能“写”锁（如调用 `trylock`）？**
全核快速路径线程都只对 `_stop_the_world` 执行纯 Load，该缓存行在所有核的 L1D 中静静保持在 **`S` 态**，零总线流量、零冲突，实现真正的**硬件锁省略**（Hardware Lock Elision）；若快速路径改为 CAS 写锁，则全核瞬间爆发 W-W `BusRdX` 风暴，并发度直接归零。
</div>

### 5.2 生产级避坑指南：旅鼠效应、状态码分流与固定开销盈亏模型

Slides 58–59 的教学代码揭示了锁订阅的正确性骨架，但直接部署到高并发生产环境还会撞上一只凶猛的性能怪兽——**旅鼠效应**（Lemming Effect）：只要有 1 个线程因为偶发时钟中断进入回退路径写 `_stop_the_world = true`，正在并发执行的其余 15 个硬件事务会瞬间全部中止，如果不做过滤直接全部涌入 `else` 争抢全局回退锁，系统就会像跳崖的旅鼠一样集体雪崩，从无锁级 HTM 退化为全串行粗粒度锁！

工业级 TSX 封装（结合 Intel Optimization Guide Ch. 12 与 Slide 60 原则）必须包含**三次防线**：

```cpp
// 生产级 Intel TSX 锁省略封装：重试退避 + 状态码分流 + 防止 Lemming Effect
constexpr int MAX_RETRIES = 4;
bool committed = false;

for (int attempt = 0; attempt < MAX_RETRIES; ++attempt) {
    // 1. 事务外短暂等待回退锁释放，防止一窝蜂冲进回退锁（抑制 Lemming Effect）
    while (_stop_the_world.load(std::memory_order_relaxed)) {
        _mm_pause();
    }
    unsigned status = _xbegin();
    if (status == _XBEGIN_STARTED) {
        if (_stop_the_world.load(std::memory_order_relaxed)) {
            _xabort(0xFF);              // 事务内只读订阅不变量
        }
        /* --- 临界区共享数据读写 --- */
        _xend();
        committed = true;
        break;
    }
    // 2. 状态码分流：若属于永久性容量溢出且硬件提示不可重试，立刻跳出进入回退路径
    if ((status & _XABORT_CAPACITY) && !(status & _XABORT_RETRY)) {
        break;
    }
    // 3. 若因显式中止（发现回退锁被占）或瞬时冲突失败，下一轮循环先 pause 等锁空再重试
}

if (!committed) {
    std::lock_guard<std::mutex> guard(fallback_mutex);
    _stop_the_world.store(true, std::memory_order_release);
    /* --- 临界区共享数据读写 --- */
    _stop_the_world.store(false, std::memory_order_release);
}
```

**TSX 性能量化模型与数据结构协同设计（Slide 60）**：
Slide 60 引用了 CMU 15-418 学生的实测基准（以及 Yoo et al., SC '13 的系统评估），提炼出两条至关重要的工程铁律：

1. **事务固定启动/提交开销模型**：单次 Intel TSX 事务（`_xbegin` + `_xend`）的固有硬件开销约等于**对同一缓存行执行 6 次原子操作**的成本：
   $$T_{\text{TSX\_overhead}} \approx 6 \cdot T_{\text{atomic\_RMW}}$$
   **量化盈亏推论**：如果一段临界区本身只需 1 次无锁 `CAS`（如原子计数器递增、简单无锁栈 `push`），套用 TSX 反而慢约 $6\times$；只有当逻辑需要跨越多个缓存行、在锁方案下需要多次细粒度加解锁（例如遍历链表/树节点并修改多处指针），或原先被迫使用粗粒度全局锁导致高核数串行瓶颈时，TSX 才能带来数量级净收益。
2. **算法与微架构协同：为何 Treap 在 TSX 下显著击败 AVL 树？（Slide 60）**：
   - **AVL 树**维持严格高度平衡，每次插入或删除后常需沿叶到根路径反复回溯检查平衡因子并执行多次单/双旋转。这既大幅膨胀了事务触碰的缓存行数量（推高 **Capacity Abort** 概率），又让大量并发线程频繁写入靠近根节点的共享祖先（引爆 **Root Contention Conflict Abort**）。
   - **树堆**（Treap）通过随机优先级维持期望 $O(\log n)$ 平衡，无需维护全局严格平衡因子，平均每次更新触碰和修改的节点数远少于 AVL 树，显著缩小了硬件读/写集合（Read/Write Set）体积，从而在 TSX 下获得远高于 AVL 树的提交率与吞吐扩展性。

---

## 六、互动实验与高阶工程自测

### 6.1 交互式实验：在缓存一致性状态机上推演 HTM 冲突与锁省略

HTM 的硬件冲突检测与 TSX 的锁订阅机制，本质上完全运行在 [Lecture 10](../10_cachecoherence/) 与 [Lecture 11](../11_directorycoherence/) 的缓存一致性事务之上。请操作下方交互式一致性状态机，逐一切换四个状态并完成对应的 HTM 映射推演：

<div data-widget="cmu418-coherence-fsm"></div>

- **实验 1（点击 `MSI: PrRd (I→S)`）**：假设本地核心在 TSX 快速路径中对 `_stop_the_world` 执行 `Load`，该缓存行进入 `S` 态并标记 `R=1, W=0`。当其余 15 个核心相继进入快速路径并发执行同一 `Load` 时，所有核心均停留在 `S` 态，为什么不会触发任何硬件中止？
- **实验 2（点击 `MSI: PrWr (S→M)`）**：若某核心进入回退路径执行 `_stop_the_world = true`，本地缓存行需从 `S -> M`，因此必须向互连发送 `BusRdX`（或 `BusUpg`）。这笔失效消息到达其他 15 个持有 `S` 态且 `R=1` 的核心时，L1D 监听控制器会触发哪一类冲突（W-R / R-W / W-W）并执行哪三步硬件回滚？
- **实验 3（点击 `MESI: PrRd 独占 (I→E→M)` 与 `Directory: 3-Hop 读脏行`）**：思考为什么在 **Lazy-Optimistic HTM**（Slide 53）中，`Store C <= 5` 不急于发起 `BusRdX`，而是在 `Xcommit` 时才发 `upgradeX C`？若在**目录一致性**（Directory-Based）多核芯片上运行 HTM（Slide 46），当远端核心发来针对本地 `W=1` 推测脏行的 `3-Hop` 转发读请求时，本地核心绝不能把推测数据直传给请求者——它应当如何响应？

### 6.2 进阶工程自测题（含完整推导与解析）

<details class="problem-details">
<summary>自测题 1：语义红线诊断——交叉标志位死锁与拆分原子块空指针竞态</summary>
<div class="details-body" markdown="1">

**题目**：阅读下面两段并发代码片段（源自 Slides 29–30）：

- **代码段甲**：线程 1 与线程 2 分别用两把不同的锁 `lock1`、`lock2` 保护临界区，在临界区内通过共享布尔变量 `flagA`、`flagB` 互相握手同步（`flagA = true; while (!flagB);` 与 `flagB = true; while (!flagA);`）。某工程师为了“现代化重构”，将 `synchronized(lock1)` 与 `synchronized(lock2)` 机械替换为 `atomic { ... }`。
- **代码段乙**：线程 1 将原本由同一把锁保护的逻辑改写为两个相邻的原子块：`atomic { ptr = A; }` 紧接 `atomic { B = ptr->field; }`；线程 2 执行 `atomic { ptr = NULL; }`。

请分别回答：
1. 代码段甲重构后必然发生什么故障？这从根本上说明了 `atomic { }` 的哪一条语义性质与锁不同？若底层 TM 恰好采用“单把全局大锁”来实现 `atomic { }`，结果是否会变好？
2. 代码段乙中所有对共享指针 `ptr` 的访问都严格包裹在 `atomic { }` 中、完全没有底层数据竞争（Data Race），为什么仍可能崩溃？该如何修复？

---

**解析与推导**：

1. **代码段甲 → 100% 必然死锁（无论底层采用何种合法 TM 实现！）**：
   - **语义根因**：事务内存的**严格隔离性**（Isolation）规定——事务提交之前，其内部全部写操作对外界绝对不可见。因此，线程 1 在 `atomic` 内写入 `flagA = true` 后，只要线程 1 还没退出 `atomic` 提交，线程 2 的 `while (!flagA)` 就永远只能读到 `false`；对称地，线程 1 的 `while (!flagB)` 也永远只能读到 `false`，双方永久互相等待提交，构成语义级死锁。
   - **即便底层用单把全局大锁实现也一样死锁**：线程 1 抢到全局锁进入第一个 `atomic` 后陷入 `while (!flagB)`，线程 2 连进入 `atomic` 写 `flagB = true` 的机会都没有，同样永久锁死。这证明 **`atomic` 不能替代所有基于锁的线程间通信模式**。
2. **代码段乙 → 高层原子性违背（Atomicity Violation）**：
   - 虽然每一次单独读写 `ptr` 都是原子的（消除了低级数据竞争），但“写入非空指针 `ptr = A`”与“基于该非空假设解引用 `ptr->field`”构成了逻辑上不可分割的复合操作。
   - 两个独立的 `atomic` 块之间存在合法的串行化交错点，线程 2 的 `atomic { ptr = NULL; }` 可精确插入其间并提交，导致线程 1 第二个原子块解引用 `NULL` 崩溃。
   - **修复**：将逻辑上需要共同保持不变式的读写操作合并入**同一个 `atomic { ptr = A; B = ptr->field; }` 块**中（或在第二个块内先判空再解引用，视业务语义而定）。

</div>
</details>

<details class="problem-details">
<summary>自测题 2：悲观 vs. 乐观冲突检测时序推演与活锁消除</summary>
<div class="details-body" markdown="1">

**题目**：假设两个并发事务 $T_0$ 与 $T_1$ 按以下时间顺序发起内存操作（初始内存 $A = 10,\, B = 20$）：

- $t=1$：$T_0$ 执行 `rd A`
- $t=2$：$T_1$ 执行 `wr A <- 15`
- $t=3$：$T_0$ 执行 `rd B`
- $t=4$：$T_0$ 尝试 `commit`
- $t=5$：$T_1$ 尝试 `commit`

请回答：
1. 在**悲观冲突检测**（Slide 40 激进“写者优先”争用管理器）下，给出 $t=1 \sim 5$ 的确切状态演变、是否发生中止或停顿，以及最终等效串行顺序；
2. 在**乐观冲突检测**（Lazy 版本 + Slide 42 提交者优先）下，给出状态演变与最终等效串行顺序；
3. 若将 $T_0$ 与 $T_1$ 均改为反复执行 `wr A`（Slide 40 Case 4），悲观写者优先为何会陷入零进展活锁？给出两种工业级争用管理器（Contention Manager）策略以彻底根除该活锁。

---

**解析与推导**：

1. **悲观检测（激进写者优先）**：
   - $t=1$：$T_0$ 读 `A=10`，`A` 加入 $R_0$。
   - $t=2$：$T_1$ 执行 `wr A <- 15`，实时检测到 $A \in R_0$（W-R 冲突）。依据“写者优先”策略，**$T_0$ 在 $t=2$ 立刻被强制 Abort 并重启**，$T_1$ 继续执行。
   - $t=3$：$T_0$ 重启后重新执行 `rd A`，检测到 $A \in W_1$（R-W 冲突，即 Slide 40 Case 2），于是 **$T_0$ 进入 Stall 停顿等待**。
   - $t=5$：$T_1$ 成功提交（`A` 更新为 `15`）；随后 $T_0$ 解除 Stall，读到 `A=15` 与 `B=20` 并完成提交。
   - **等效串行顺序**：$T_1 \to T_0$（付出 1 次中止重启与停顿代价）。
2. **乐观检测（Lazy 版本 + 提交者优先）**：
   - $t=1$：$T_0$ 读 `A=10`（$R_0=\{A\}$）。
   - $t=2$：$T_1$ 将 `A <- 15` 写入私有 Write-Buffer（$W_1=\{A\}$），既不污染主存，也不干扰 $T_0$。
   - $t=3$：$T_0$ 读 `B=20`（$R_0=\{A, B\}$）。
   - $t=4$：$T_0$ 到达提交点。因 $W_0=\emptyset$ 且此前无任何写事务提交过，**$T_0$ 直接成功提交**！
   - $t=5$：$T_1$ 到达提交点。因 $R_1=\emptyset$，获取 `A` 独占权并将 `15` 刷入内存，**$T_1$ 同样一次成功提交**！
   - **等效串行顺序**：$T_0 \to T_1$（**零中止、双双一次通过**，充分展现乐观检测在 Case 3 的并发优势）。
3. **活锁根因与两种工业级消除策略**：
   - **根因**：双方交替抢占 `A` 的写所有权时，后发写者每次都无条件杀死先发写者，导致谁都撑不到 `commit`。
   - **策略 1（Timestamp / Age Priority，最老事务优先）**：为每个事务首次启动分配全局唯一单调时间戳（重启时保留原始时间戳），冲突时总是更老的事务获胜、年轻事务 Stall 或退让。全系统存在唯一最老事务，数学上保证其必能无干扰完成提交。
   - **策略 2（Polka：工作量优先 + 指数随机退避）**：优先保护写集更大（已完成更多有效工作）的事务防止长事务饿死；同时对被中止方施加 $[0, 2^k]$ 周期的随机指数退避（Exponential Backoff），迅速打破双核锁步对称节拍。

</div>
</details>

<details class="problem-details">
<summary>自测题 3：Best-Effort HTM 组相联容量中止的精确几何计算</summary>
<div class="details-body" markdown="1">

**题目**：某支持 Intel TSX 的处理器配备 **32 KB、8 路组相联、缓存行大小为 64 B** 的私有 L1D 缓存。现有一个硬件事务需依次读取 `double A[N]` 中每隔 $S$ 字节的 9 个元素（即地址 `base + k*S`，$k = 0, 1, \dots, 8$，总共仅触碰 $9 \times 64 = 576\text{ B}$ 缓存行，不到 L1D 总容量的 $2\%$）。

1. 计算该 L1D 缓存的组数 $N_{\text{sets}}$ 及使连续访问全部哈希落入同一缓存组的最小步长 $S_{\text{conflict}}$；
2. 证明当 $S = S_{\text{conflict}}$ 时，即便系统处于单线程零争用状态，该硬件事务的提交成功率仍严格为 **0%**；
3. 若业务算法无法更改跨步访问逻辑，系统工程师应采取哪两类措施避免性能崩溃？

---

**解析与推导**：

1. **缓存几何参数推导**：
   - 单路容量（Way Size）为：
     $$\text{Way Size} = \frac{C}{A} = \frac{32\text{ KB}}{8} = 4096\text{ B} = 4\text{ KB}$$
   - 缓存组数为：
     $$N_{\text{sets}} = \frac{4096\text{ B}}{64\text{ B}} = 64\text{ sets}$$
   - 物理地址低 6 位（$2^6 = 64\text{ B}$）为行内偏移（Offset），第 6–11 位（$2^6 = 64$ 组）为组索引（Set Index），第 12 位及以上为 Tag。凡相距 $4096\text{ B}$（恰好 1 个标准 4 KB 内存页！）整数倍的地址均拥有**完全相同的 Set Index**：
     $$S_{\text{conflict}} = \mathbf{4096\text{ B}}$$
2. **100% 确定性容量中止证明**：
   - 当 $S = 4096\text{ B}$ 时，9 个元素的地址具有互异 Tag，却全部映射到同一个缓存组 `Set(base)`。
   - 前 8 次读取（$k=0 \dots 7$）填满该组全部 8 路，且这 8 条缓存行的硬件读集标志位 `R` 均为 `1`。
   - 执行第 9 次读取（$k=8$）时，硬件必须从这 8 路中逐出（Evict）一行以装入新行；但所有 8 路都带有 `R=1`（属于活跃事务读集，一旦逐出将丧失一致性监听能力）。硬件被迫当场触发 **Capacity Abort（`_XABORT_CAPACITY`）**。因此单线程下也必然 100% 失败。
3. **两类工程缓解措施**：
   - **数组/结构体填充（Padding）打破 2 的幂次步长**：例如在矩阵按列访问或哈希桶数组对齐时，将行跨度从 $4096\text{ B}$ 填充为 $4096 + 64 = 4160\text{ B}$，使连续 9 次读取均匀散列到 9 个不同缓存组，彻底消除组相联冲突；
   - **按中止状态码快速短路回退**：检查 `_xbegin()` 返回值——若检测到 `(status & _XABORT_CAPACITY) && !(status & _XABORT_RETRY)`，表明属于结构性溢出而非瞬时争用，应**立即跳出重试循环切入回退路径**（或拆分大事务），避免白白反复重跑注定失败的硬件事务。

</div>
</details>

<details class="problem-details">
<summary>自测题 4：TL2 Opacity 僵尸事务拦截与全局时钟瓶颈量化</summary>
<div class="details-body" markdown="1">

**题目**：考虑 Sun TL2 软件事务内存系统，回答以下两个系统设计问题：

1. 假设共享内存中有 `int *p = &valid_obj; bool alive = true;`（不变式：只要 `alive == true`，`p` 必为非空合法指针）。线程 $T_1$ 执行 `atomic { alive = false; p = NULL; }`，线程 $T_2$ 执行：
   ```cpp
   atomic {
       if (alive) {
           int v = *p;   // 若未满足 Opacity，可能解引用 NULL 触发 SIGSEGV！
       }
   }
   ```
   假设全局时钟初始 `GVC = 10`（`alive` 与 `p` 锁表版本号均为 `10`）。请逐步追踪 TL2 如何在解引用 `*p` 之前拦截该崩溃。
2. 假设某 64 核服务器上运行着纯写入型微事务负载（每个写事务仅改 1 个随机数组元素，数据冲突概率几乎为 0）。在 TL2 中，随着核心数从 1 扩展到 64，吞吐量不仅没有线性上升反而急剧倒退。请从底层缓存一致性（MESI）角度指出瓶颈所在，并说明只读事务为何不受此瓶颈影响。

---

**解析与推导**：

1. **TL2 拦截悬空指针崩溃的逐步追踪**：
   - $t_1$：$T_2$ 调用 `tx_begin()`，快照版本号 $\text{rv} = \text{GVC} = 10$。
   - $t_2$：$T_2$ 执行 `tx_read(&alive)`，查锁表见 `L=0, v=10 <= 10`，读到 `true` 并进入 `if` 分支。
   - $t_3$：$T_1$ 执行并提交 `alive = false; p = NULL;`：锁住对应条纹，执行 `wv = FAA(GVC, 1) + 1 = 11`，将 `alive = false, p = NULL` 写回主存，并将两条纹的锁表更新为 `(L=0, v=11)`。
   - $t_4$：$T_2$ 在解引用 `*p` 之前，必须先经由插桩调用 `tx_read(&p)` 读取指针值。`tx_read(&p)` 查锁表发现 `v(p) = 11 > rv(10)`！TL2 **立刻中止并回滚 $T_2$**，既不返回 `NULL` 给用户代码，更绝不会执行后续 `*p` 解引用指令，从根本上杜绝 `SIGSEGV`。
2. **64 核纯写负载扩展性塌方的 MESI 根因**：
   - **根因（全局时钟 `GVC` 缓存行乒乓）**：TL2 规定**每一个写事务在提交 Step B 时都必须对同一个全局原子变量 `GVC` 执行 `FetchAndAdd`**。即便 64 个核修改的是完全不相交的 64 个数组元素（零逻辑数据冲突），这 64 个核在每次提交时仍会疯狂争抢 `GVC` 所在的**同一条 64 B 缓存行**，引发全系统 `BusRdX` 失效风暴与严重的一致性互连拥塞（类似 [Lecture 16](../16_synchronization/) 中的集中式自旋锁热点）。
   - **只读事务为何豁免**：在 TL2 中，只读事务（`Write-Buffer` 为空）只在 `tx_begin()` 时读一次 `GVC`（若无写事务修改，`GVC` 缓存行安静停留在全核的 `S` 态），提交时**既不加锁也不递增 `GVC`**，因此纯读负载下可实现近乎线性的多核扩展。

</div>
</details>

<details class="problem-details">
<summary>自测题 5：Intel TSX 回退锁订阅竞态与 trylock 并发雪崩剖析</summary>
<div class="details-body" markdown="1">

**题目**：在实现基于 Intel TSX 的并发哈希表时，两位工程师分别提出了如下改动方案：

- **方案甲**：为了省去额外的 `_stop_the_world` 原子变量，直接复用回退路径的 `pthread_mutex_t mtx`，并在快速路径 `_xbegin()` 之后调用 `if (pthread_mutex_trylock(&mtx) != 0) _xabort(0xFF);` 来检查回退锁是否被占用（提交前再调用 `pthread_mutex_unlock(&mtx)`）。
- **方案乙**：为了支持大规模批处理，工程师将每次插入 500 个随机键值的整个 `for` 循环都包进了同一个 `_xbegin() ... _xend()` 事务，并在实测中发现吞吐量比普通粗粒度锁还慢 $30\%$。

请分别从硬件一致性与 TSX 微架构特性角度诊断两套方案为何惨败，并给出正确工程改写。

---

**解析与推导**：

1. **方案甲为何彻底摧毁并发性（并发度归零）**：
   - `pthread_mutex_trylock(&mtx)` 底层会执行原子读-改-写指令（如 x86 `LOCK CMPXCHG`），实质上对互斥锁内部状态字发出了**写操作**（将 `mtx` 所在缓存行纳入事务的 **Write-Set，置 `W=1`** 并触发 `BusRdX`）。
   - 结果导致所有试图并发走 TSX 快速路径的核心都在争写同一条 `mtx` 缓存行，瞬间引爆全核 **W-W 硬件冲突中止风暴**——同一时刻全系统最多只能有一个核心成功提交，彻底丧失锁省略并行度，甚至因为频繁中止重跑而远慢于普通互斥锁！
   - **正确改写**：快速路径只能对锁状态执行**纯只读加载**（Pure Load），例如使用自定义自旋锁内部暴露的 `std::atomic<int> locked` 标志位，在事务内执行 `if (locked.load(std::memory_order_relaxed) != 0) _xabort(0xFF);`。该操作仅将锁缓存行以 `S` 态置入 **Read-Set（`R=1, W=0`）**，全核零冲突并发读，同时保证一旦有回退线程写入 `locked = 1` 立刻触发所有在途硬件事务同步中止。
2. **方案乙为何比粗粒度锁还慢 $30\%$**：
   - **两重叠加打击**：① 批处理 500 个随机键值几乎必然触碰超过数百条缓存行，远超 32 KB L1D 的追踪容量与 8 路组相联上限，导致几乎 100% 触发 **Capacity Abort**；② 事务在跑完大量插入后才溢出中止，不仅浪费了大量无效指令周期，还反复触发重试最终全部挤进回退锁（叠加 **Lemming Effect**），总体开销等于“白跑失败的硬件事务 + 粗粒度锁串行执行”，自然慢于直接加粗粒度锁。
   - **正确改写**：遵循 Slide 60 的**最小化追踪集合原则**——将事务粒度收缩到**单次哈希表插入**（通常仅触碰 1 个桶头与 1–2 个链表节点，极小读写集），仅把真正需要原子性的最小操作序列包入 TSX，并在遇到不可重试的 `_XABORT_CAPACITY` 时立刻短路退回锁路径。

</div>
</details>

---

**延伸阅读与后续衔接**：本讲系统构建了多地址原子操作的软硬件实现谱系——上承 [Lecture 10：监听缓存一致性](../10_cachecoherence/)、[Lecture 16：同步原语与锁](../16_synchronization/) 与 [Lecture 17：无锁数据结构](../17_lockfree/)，将单地址监听推演至多地址集合的乐观并发与硬件锁省略。接下来，[Lecture 19：多核虚拟内存与 TLB 一致性](../19_virtualmemory/) 将深入跨核页表修改引发的 TLB Shootdown 核间中断风暴（这也是触发 HTM 非冲突中止的重要系统源头）；而 [Lecture 20：硬件内存一致性模型](../20_consistency/) 将揭开编译器与处理器乱序重排的底层契约（SC / TSO / Relaxed），补全多核并发正确性的最后一块拼图。工业界关于 TSX 实证评测的经典文献可进一步研读 Slide 62 推荐的 R. M. Yoo 等人发表于 SC '13 的论文 *Performance Evaluation of Intel® Transactional Synchronization Extensions for High-Performance Computing*。
