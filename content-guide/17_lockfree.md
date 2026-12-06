本精学导读面向需要从**微架构缓存一致性、精确并发交错轨迹与内存回收正确性**三个维度彻底掌握并发数据结构的工程师与研究者。Lecture 17 在 CMU 15-418 课程体系中处于承上启下的枢纽位置：它直接建立在 **Lecture 10–12（MESI 缓存一致性协议）** 与 **Lecture 16（硬件原子指令与自旋锁）** 之上，揭示为何仅靠互斥锁无法在多道程序与高争用环境中兼顾可扩展性与非阻塞进展，并直接引出 **Lecture 18（事务内存）** 与 **Lecture 20（弱内存一致性模型）** 的硬件支持需求。

---

## 一、系统全局视角：从硬件原子原语到并发数据结构谱系

### 1.1 为什么“单地址原子指令”无法直接保护多节点数据结构？

硬件提供的原子读-改-写指令（如 CUDA 原子原语、GCC `__sync_*`、C++11 `std::atomic<T>` 与 x86 `LOCK CMPXCHG`）一次只能保证**单个对齐内存字（或连续双字，如 16 字节）**的原子性：

![Slide 5：GCC 原子内建函数族（__sync_fetch_and_* 与 __sync_*_and_fetch）清单，封装了底层硬件单地址 RMW 原子指令](/assets/images/17_lockfree_s05.png)

在硬件层面（Slide 8），x86 `LOCK` 前缀的现代执行路径并不总是锁死整个系统总线，而是优先执行**缓存行锁定（Cache Locking）**：核心通过 MESI 协议取得目标缓存行的 **Modified（M）** 独占权后，在本地原子微操作完成前屏蔽或 NACK 外部针对该缓存行的一切探听/目录请求；只有当目标地址跨越两个缓存行边界（unaligned split lock）或位于不可缓存内存（UC）时，才退化为昂贵的全局总线锁（Bus Lock）。

然而，链表、队列、跳表和树都横跨**多个离散分配的堆节点地址**。用单个 CAS 无法同时原子修改 `A->next` 与 `B->next` 这两个不连续的地址。这一硬件约束直接催生了并发数据结构设计的两条演进主线：
1. **缩小锁粒度与消除读路径写操作**：全局锁 $\rightarrow$ 手递手锁（Lock Coupling）$\rightarrow$ 乐观锁（Optimistic）$\rightarrow$ 惰性锁（Lazy）。
2. **完全消除互斥锁，以“逻辑状态机 + 协作帮助 + 延迟内存回收”构建非阻塞结构**：Treiber 无锁栈、Michael-Scott 无锁队列、Harris 无锁链表。

<div class="callout" markdown="1">
**核心硬件直觉：不要把“无锁”等同于“无争用”或“更快”**
在 MESI 一致性协议下，任何修改共享内存（无论是加锁写 `lock->state`，还是无锁执行 `CAS(&top, old, new)`）都必须请求目标缓存行的 **Read-For-Ownership（RFO）**，导致其他核心副本全部失效（Invalidation）。高争用下，无锁算法的 CAS 循环同样会触发缓存行在核心间剧烈乒乓（Cache-Line Bouncing）和活锁式的反复重试。无锁的决定性价值在于**非阻塞进展保证**——操作系统抢占、缺页中断或线程崩溃不会把整个系统拖入全局停顿。
</div>

---

## 二、细粒度锁的四阶演进与缓存一致性开销剖析

以有序单链表（`insert` / `delete` / `contains`）为例，我们可以精确量化四种锁策略在**并行度、遍历期写操作、死锁安全性与空间开销**上的权衡：

| 同步方案 | 遍历期是否加锁 | 遍历期是否触发 MESI 写失效 | 额外元数据开销 | 死锁风险 | 典型瓶颈 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. 单全局锁（Coarse-Grained）** | 入口加 1 把全局锁 | 1 次 RFO（全局热点） | 1 个 `Lock` | 无（单锁） | 所有操作完全串行化 |
| **2. 手递手锁（Hand-over-Hand）** | 每走一步锁 `cur`、放 `old_prev` | **$O(N)$ 次 RFO 写操作** | 每节点 1 个 `Lock` | 无（严格表头到表尾偏序） | 原本只读的遍历沦为逐节点缓存行争夺 |
| **3. 乐观锁（Optimistic）** | 不加锁；找到后再锁 `prev`/`cur` 并二次遍历验证 | 仅定位处 2 次加锁 | 每节点 1 个 `Lock` | 无（按序锁 `prev` 再锁 `cur`） | 每次操作需遍历链表 **2 遍**（查找 + 验证） |
| **4. 惰性锁（Lazy）** | 查找不加锁；锁 `prev`/`cur` 后 $O(1)$ 校验 `marked` | 仅定位处 2 次加锁；`contains` 零写入 | 每节点 1 个 `Lock` + 1 bit `marked` | 无 | `contains()` 达到 **Wait-Free**；仍需阻塞式修改 |

### 2.1 为什么手递手锁（Slide 21）死锁免疫，却在硬件上开销高昂？

1. **死锁免疫的形式化证明**：设链表中所有节点按指针可达关系构成严格全序 $v_0 \prec v_1 \prec \dots \prec v_k$（其中 $v_0$ 为 `head`）。任意线程执行 `insert` 或 `delete` 时，若当前持有锁 $L(v_i)$，其下一次请求加锁的目标必为 $v_i\text{->next} = v_{i+1}$，满足 $v_i \prec v_{i+1}$。锁依赖图中不存在反向边，故不可能形成循环等待环（Cycle in Wait-For Graph）。
2. **缓存一致性层面的隐蔽代价**：在不加锁的单线程链表遍历中，加载每个节点仅触发 MESI 的 **Shared（S）** 状态读共享，多核可并行将热节点缓存在各自 L1D Cache 中。而手递手锁在遍历每个节点时都必须执行 `lock(cur->lock)` 和 `unlock(old_prev->lock)`——**每一次加锁/解锁都是原子写操作**，强迫缓存行进入 **Modified（M）** 状态并广播失效消息，导致所有正在遍历表头附近节点的线程发生严重的伪串行化与总线/片上互连拥塞。

### 2.2 进展保证的严格层级（Progress Guarantees）

假设共有 $P$ 个线程并发访问共享数据结构，调度器可在任意指令边界暂停或抢占任意线程：

- **无等待（Wait-Free）**：对**任意线程 $t_i$**，存在有限步数上界 $B$，使得 $t_i$ 在自己执行不超过 $B$ 步内必定完成操作（即使其余 $P-1$ 个线程无限快地干扰或彻底挂起）。例如硬件原子 `fetch_and_add`、Lazy List 的 `contains()`、以及 Slide 27–28 的 SPSC 队列。
- **无锁（Lock-Free）**：在系统整体执行足够多步后，**至少存在某一个线程 $t_j$** 完成其操作。单个线程可能因每次 CAS 都撞上其他线程成功提交而被迫重试（**允许个别线程饥饿**），但只要有线程被调度运行，系统总吞吐必然前进。
- **无障碍（Obstruction-Free）**：仅当某个线程 $t_i$ 在一段足够长的时间窗口内**孤立执行**（其他所有线程均暂停）时，$t_i$ 保证在有限步内完成。高争用下两个线程可能互相撤销对方进度而陷入**活锁（Livelock）**。
- **阻塞（Blocking）**：存在某个调度交错，使单个被抢占的线程（例如持锁时发生缺页中断、被 OS 换出或崩溃）阻止其他所有活跃线程完成操作，引发**优先级反转（Priority Inversion）**与**锁护航（Lock Convoying）**。

---

## 三、精确并发交错追踪（一）：Harris 无锁链表与原子 LSB 逻辑删除位

### 3.1 为什么“纯指针 CAS 物理删除”必然损坏链表？（Slide 37 精确交错）

回顾 Slide 37 展示的灾难场景：

![Slide 37：无锁链表并发删除 B 与在 B 后插入 E 的竞态示意图——两条作用于不同内存地址（A->next 与 B->next）的 CAS 同时成功，导致 E 被挂在已脱离链表的节点 B 上而静默丢失](/assets/images/17_lockfree_s37.png)

假设链表初始状态为 `A -> B -> C -> D`，线程 $T_1$ 执行 `delete(B)`，线程 $T_2$ 并发执行 `insert_after(B, E)`。如果尝试仅用单步 CAS 实现删除与插入，将出现如下致命交错：

```text
初始链表:  [A] -----> [B] -----> [C] -----> [D]

时刻 t1:  T1 (delete B) 读取 prev = A, cur = B, succ = B->next (= C)
时刻 t2:  T2 (insert E after B) 读取 prev = B, old_next = C; 构造 E->next = C
时刻 t3:  T1 执行 CAS(&A->next, B, C)  -->  成功! (A->next 改为 C)
时刻 t4:  T2 执行 CAS(&B->next, C, E)  -->  成功! (B->next 依然是 C, CAS 毫无察觉!)

最终内存状态:
          主链表:  [A] -------------------> [C] -----> [D]
                                            ^
          孤岛:          [B] -----> [E] ----+   <-- E 虽返回插入成功，却彻底不可达!
```

不仅如此，**并发删除相邻节点** `delete(B)` 与 `delete(C)` 也会因同样原因失效：`T1` 将 `A->next` 改为 `C`，`T2` 将 `B->next` 改为 `D`，两条 CAS 同时成功，结果本应被删除的 `C` **依然残留在主链表 `A -> C -> D` 中**！

**根因定位**：`delete(B)` 必须同时保证两个地址的条件——`A->next == B` 且 **`B->next` 在摘除期间未被任何并发写修改**。由于单地址硬件 CAS 无法同时原子校验 `&A->next` 与 `&B->next`，我们必须**先把 `B->next` 原子地冻结为不可变状态**。

### 3.2 Harris (2001) 两阶段原子删除：借用指针 LSB 作为逻辑标记位

在 64 位（或 32 位）系统中，动态分配的 `Node` 对象至少按 4 字节或 8 字节对齐，因此所有合法指针地址的**最低有效位（LSB，bit 0）恒为 `0`**。Harris 算法将逻辑删除标志位直接打包进 `next` 指针的 LSB 中：

```cpp
// 指针位操作辅助函数（要求 alignof(Node) >= 2）
static inline Node* get_unmarked(Node* ptr) {
    return reinterpret_cast<Node*>(reinterpret_cast<uintptr_t>(ptr) & ~uintptr_t(1));
}
static inline Node* get_marked(Node* ptr) {
    return reinterpret_cast<Node*>(reinterpret_cast<uintptr_t>(ptr) | uintptr_t(1));
}
static inline bool is_marked(Node* ptr) {
    return (reinterpret_cast<uintptr_t>(ptr) & uintptr_t(1)) != 0;
}
```

**为什么必须把 mark bit 塞进 `next` 指针内部，而不能像 Lazy List 那样放成独立字段 `bool marked`？**
因为若 `marked` 与 `next` 分属两个独立内存字，硬件单字 CAS 无法在更新 `B->next` 时原子检验 `B->marked == false`！将两者合并到同一个 64 位机器字后，**任何修改 `B->next` 的 CAS 都在硬件指令层面原子地校验了 `LSB == 0`**。

### 3.3 精确追踪 Harris 两阶段删除如何化解并发插入竞态

重放与 3.1 完全相同的并发场景：$T_1$ 执行 `delete(B)`，$T_2$ 执行 `insert_after(B, E)`：

```text
初始链表:  [A | next=B,0] ---> [B | next=C,0] ---> [C | next=D,0]
           (记号 <addr, mark> 表示指针地址与 LSB 标记位)

--- 阶段 1：逻辑删除（Logical Deletion，线性化点！）---
时刻 t1:  T1 定位 A->B->C，读取 B->next = <C, 0>
时刻 t2:  T2 准备在 B 后插入 E，读取 B->next = <C, 0>，构造 E->next = <C, 0>
时刻 t3:  T1 执行 CAS(&B->next, <C, 0>, <C, 1>)  -->  成功!
          此时状态:  [A | B,0] ---> [B | C,1] ---> [C | D,0]
                     B 已被逻辑删除且 B->next 被永久冻结!

时刻 t4:  T2 执行 CAS(&B->next, <C, 0>, <E, 0>)  -->  必然失败!
          (实际值为 <C, 1> != 期望值 <C, 0>)
          T2 发现 B->next 已被标记，放弃插在 B 后，重新调用 search() 定位有效前驱 A。

--- 阶段 2：物理摘除（Physical Unlink）与协作帮助（Helping）---
时刻 t5:  假设 T1 在 t3 后立刻被操作系统抢占挂起!
时刻 t6:  T2 重新执行 search() 从头遍历，遇到节点 B 发现 is_marked(B->next) == true:
          T2 主动替 T1 执行物理摘除: CAS(&A->next, <B, 0>, <C, 0>)  -->  成功!
          主链表变为:  [A | C,0] -----------------> [C | D,0]
时刻 t7:  T2 现在在有效位置 (A 与 C 之间) 构造 E->next = <C, 0>，
          执行 CAS(&A->next, <C, 0>, <E, 0>)  -->  成功!
          最终主链表:  [A | E,0] ---> [E | C,0] ---> [C | D,0]  (完全一致!)
```

**关键不变量验证**：
1. **原子线性化点（Linearization Point）**：节点 `B` 从集合中消失的逻辑瞬间精确发生在阶段 1 的 `CAS(&B->next, <C,0>, <C,1>)` 成功那一刻；阶段 2 的物理摘除只是清理垃圾路径，可以由 $T_1$ 完成，也可以由任意路过的线程在 `search()` 中协助完成。
2. **为何不会出现“A 自己也被删却被 T2 改写 `A->next`”？**：注意阶段 2 与插入操作中，`CAS(&A->next, <B, 0>, ...)` 的期望值要求 `A->next` 的 LSB 同样为 `0`。若 `A` 已被其他线程逻辑标记为删除（`<B, 1>`），该 CAS 也会立刻失败并触发从头重新搜索。

---

## 四、精确并发交错追踪（二）：Michael-Scott 无锁 MPMC 队列

Slide 27–29 给出了单生产者单消费者（SPSC）有界/无界无锁队列，其无锁性高度依赖“仅有一个写者修改 `tail`、仅有一个读者修改 `head`”。当扩展到**多生产者多消费者（MPMC）**时，Slide 41 推荐的经典算法是 **Michael & Scott (1996) 无锁队列**。

### 4.1 为什么必须引入“永不为空的哑元哨兵节点（Dummy Sentinel Node）”？

假设我们不设哨兵节点，空队列用 `head == NULL && tail == NULL` 表示。考虑队列中**仅剩最后一个元素 `X`** 时（`head == tail == X`），生产者 $T_p$ 并发执行 `enqueue(Y)`，消费者 $T_c$ 并发执行 `dequeue()`：
- $T_c$ 需要把 `head` 置为 `NULL`，**同时**把 `tail` 置为 `NULL`（否则下次入队会链接到已出队并释放的 `X` 上）。
- $T_p$ 需要修改 `X->next = Y`，**同时**把 `tail` 置为 `Y`。
- 这要求原子地协同修改 `head`、`tail`、`X->next` 三个不连续地址——单字 CAS 根本无法实现！

**哑元哨兵节点的解耦威力**：
Michael-Scott 队列初始化时创建一个永远存在的哨兵节点 `D`（`head = tail = D`，`D->next = NULL`）。其核心不变量为：
- **`head` 永远指向当前哨兵节点**，真正的队首有效数据存放在 **`head->next->value`** 中。
- **`dequeue` 从不删除旧哨兵所指向的下一个节点的数据位置，而是将 `head` 原子前移至 `head->next`**，让刚读出数据的节点成为**新的哨兵节点**，再回收旧哨兵！
- 因此，**队列中的链表永远至少包含 1 个节点**，`head` 与 `tail` 永远不为 `NULL`：`enqueue` 只写入 `tail->next` 与 `tail`，`dequeue` 只修改 `head`（并在极端边界协助推进 `tail`），彻底消除了空队列边界上的双地址耦合。

### 4.2 精确交错：`enqueue` 两步非原子性与 `tail` 滞后的协作帮助机制（Helping）

`enqueue(val)` 必须完成两项内存更新：
1. **Step 1（链接新节点，线性化点）**：`CAS(&tail->next, NULL, node)`
2. **Step 2（推进尾指针）**：`CAS(&q->tail, tail, node)`

由于两步无法合并为一条原子指令，**Step 1 之后、`tail` 指针必然存在短暂滞后（Lagging Tail）窗口**。追踪若没有“帮助机制”会发生什么，以及 Michael-Scott 如何用帮助机制保住 Lock-Free 性质：

```text
初始队列:  head --> [D | next=NULL] <-- tail

--- 场景：T1 执行 enqueue(10)，T2 并发执行 enqueue(20) ---

时刻 t1:  T1 分配 N1(10)，读 tail = D, next = D->next (= NULL)
时刻 t2:  T1 执行 Step 1: CAS(&D->next, NULL, N1)  -->  成功!
          当前内存状态（tail 滞后!）:
          head --> [D | next=N1] ---> [N1(10) | next=NULL]
                     ^
                    tail (尚未更新!)

时刻 t3:  T1 在执行 Step 2 前被操作系统长时间抢占挂起!

时刻 t4:  T2 分配 N2(20)，进入 enqueue(20) 循环:
          读取 tail = D, next = D->next (= N1 != NULL)!
          >>> 如果没有 Helping 机制:
              T2 只能干等 T1 苏醒来更新 tail —— 算法退化为【阻塞算法】，违反 Lock-Free!
          >>> Michael-Scott Helping 机制:
              T2 观测到 next != NULL，立刻替 T1 执行:
              CAS(&q->tail, D, N1)  -->  成功!
          当前内存状态:
          head --> [D | next=N1] ---> [N1(10) | next=NULL]
                                        ^
                                       tail (已被 T2 协助推进!)

时刻 t5:  T2 进入下一轮循环:
          读取 tail = N1, next = N1->next (= NULL)
          执行 Step 1: CAS(&N1->next, NULL, N2)  -->  成功!
          执行 Step 2: CAS(&q->tail, N1, N2)     -->  成功!
          队列变为: head -> D -> N1(10) -> N2(20) <- tail

时刻 t6:  很久以后 T1 苏醒，继续执行它原本的 Step 2:
          CAS(&q->tail, D, N1)  -->  失败 (此时 q->tail == N2 != D)
          T1 无需重试！因为 Step 1 早已成功提交，且 CAS 失败恰好说明已有其他线程帮它推进了 tail，
          T1 直接安全返回!
```

**Michael-Scott 队列核心实现（含 `enqueue` 与 `dequeue` 双向帮助）**：

```cpp
void enqueue(MSQueue* q, int value) {
    Node* node = new Node{value, nullptr};
    while (true) {
        Node* tail = q->tail.load();
        Node* next = tail->next.load();
        if (tail == q->tail.load()) {              // 校验一致性快照
            if (next == nullptr) {                 // tail 确实处于链表末端
                if (tail->next.compare_exchange_strong(next, node)) {
                    // Step 1 成功：尝试推进 tail（失败也没关系，说明已被他人协助推进）
                    q->tail.compare_exchange_strong(tail, node);
                    return;
                }
            } else {
                // Helping：tail 滞后于真实表尾，主动帮停滞的线程推进 tail
                q->tail.compare_exchange_strong(tail, next);
            }
        }
    }
}

bool dequeue(MSQueue* q, int* result) {
    while (true) {
        Node* head = q->head.load();
        Node* tail = q->tail.load();
        Node* next = head->next.load();
        if (head == q->head.load()) {              // 校验一致性快照
            if (head == tail) {
                if (next == nullptr)
                    return false;                  // 队列真为空
                // 队列非空但 tail 滞后于 head，必须先协助推进 tail，防止 head 越过 tail！
                q->tail.compare_exchange_strong(tail, next);
            } else {
                // 必须在 CAS 移动 head 之前先读出 value，防止节点成为新哨兵后被他人出队释放
                *result = next->value;
                if (q->head.compare_exchange_strong(head, next)) {
                    retire(head);                  // 安全延迟回收旧哨兵（需配合内存回收机制）
                    return true;
                }
            }
        }
    }
}
```

> 注意：在 64 位无锁实现中，上述 `CAS(&q->head, ...)` 与 `CAS(&q->tail, ...)` 同样面临 ABA 问题与 `next->value` 悬空读问题，生产代码必须配合下节的 **DWCAS / Hazard Pointers / EBR** 之一完成内存安全闭环。

---

## 五、精确并发交错追踪（三）：Treiber 栈 ABA 灾难与内存回收机制深度对比

### 5.1 Free-List 地址复用下的 ABA 腐化交错轨迹（Slide 31 & 34）

Treiber 栈的核心操作是 `pop()` 中的 `CAS(&s->top, old_top, new_top)`。许多人误以为 ABA 只是“极其罕见的巧合”，但在高频分配器（如 `jemalloc`/`tcmalloc` 的线程本地 Free-List 或对象池）中，**刚被释放的节点地址会立刻被下一次 `new` 以 LIFO 顺序优先重用**，使 ABA 成为高概率必然触发的致命缺陷！

下面追踪**两种后果截然不同、同样致命的 ABA 交错**：

#### 交错 A：丢失节点（Lost Node，对应 Slide 31）

```text
初始栈:   top --> [A | next=B] ---> [B | next=C] ---> [C | next=NULL]

时刻 t1:  T0 进入 pop(): 读 old_top = A, 读 new_top = A->next (= B), 随后在 CAS 前挂起!
时刻 t2:  T1 执行 pop(): 弹出 A (栈变为 top -> B -> C)
时刻 t3:  T1 修改 A 并保存，接着 push(D) (栈变为 top -> D -> B -> C)
时刻 t4:  T1 重新 push(A) (或释放 A 后立刻分配新节点恰好复用地址 A)
          此时栈变为:  top --> [A | next=D] ---> [D | next=B] ---> [B] ---> [C]
时刻 t5:  T0 苏醒，执行 CAS(&s->top, old_top=A, new_top=B):
          比较 *(&s->top) == A?  ==>  TRUE! (位模式完全相同!)
          CAS 成功将 s->top 篡改为 B!

最终灾难:  top --> [B] ---> [C]   (节点 D 被永久孤立丢失!)
```

#### 交错 B：栈顶指向已释放内存（Freed-Node Resurrection，更致命的 Free-List 场景）

```text
初始栈:   top --> [A | next=B] ---> [B | next=C] ---> [C | next=NULL]

时刻 t1:  T0 进入 pop(): 读 old_top = A, 读 new_top = B, 在 CAS 前挂起!
时刻 t2:  T1 执行 pop() 弹出 A 并放入 allocator free-list (栈变为 B -> C)
时刻 t3:  T1 执行 pop() 弹出 B 并彻底 free(B) 归还分配器 (栈变为 C; B 已被销毁!)
时刻 t4:  T1 执行 push(99): 分配器从 LIFO free-list 恰好重新分配出地址 A!
          T1 置 A->value = 99, A->next = C, CAS 成功使栈变为: top --> [A | next=C] ---> [C]
时刻 t5:  T0 苏醒，执行 CAS(&s->top, A, B)  -->  成功!

最终灾难:  top --> [B (已释放/已被挪作他用的野内存!)]
          此后所有线程的 pop/push 均会读写野指针，触发段错误或任意内存破坏!
```

### 5.2 区分两个正交问题：ABA 问题 vs Use-After-Free（UAF）问题

阅读 Slide 32 与 Slide 34 时，务必在脑中清晰切分这两个常被混淆的缺陷：

1. **ABA 问题**：`CAS(&top, old_top, new_top)` 的**逻辑误判**——指针值回到 `A`，但链表拓扑已经改变，导致写入过期的 `new_top`。
2. **Use-After-Free（UAF）问题（Slide 34）**：早在执行 CAS 之前，执行 `Node* new_top = old.top->next;` 这一行解引用时，`old.top` 指向的堆内存可能已经被另一线程 `pop()` 并 `delete` 甚至 `munmap` 归还给操作系统！**哪怕你用了 128 位 `cmpxchg16b` 计数器（DWCAS），也绝对无法阻止 `old.top->next` 触发 SIGSEGV 崩溃！**

![Slide 33：x86 架构的宽比较交换指令 cmpxchg8b 与 cmpxchg16b，要求指针与版本号计数器在内存中连续对齐排布](/assets/images/17_lockfree_s33.png)

### 5.3 三大工程解法深度对比：DWCAS vs Hazard Pointers vs Epoch-Based Reclamation

为了在无锁数据结构中同时攻克 ABA 与 UAF，工业界演化出三类主流架构方案：

| 对比维度 | 双宽带标签 CAS（DWCAS / `cmpxchg16b`） | 险象指针（Hazard Pointers, Michael 2004） | 基于纪元的回收（EBR / RCU 风格, Fraser 2004） |
| :--- | :--- | :--- | :--- |
| **核心原理** | 将 `{Node* ptr, uint64_t tag}` 打包为 16 字节对齐结构，每次修改原子递增 `tag` | 每线程维护 $K$ 个全局可见的 `HP[tid][k]` 槽位；解引用节点前先宣告指针 + StoreLoad 屏障 + 二次验证 | 维护全局纪元 `global_epoch`（通常模 3 循环，配 3 个 limbo 列表）；线程进入操作时登记当前 epoch，退出时注销 |
| **解决 ABA？** | **是**（64 位 `tag` 即使每秒 $10^9$ 次操作也需约 584 年才回绕；32 位 `tag` 则仅数秒回绕，需警惕！） | **间接解决**（只要任意线程的 HP 指向节点 `A`，`A` 就绝不会被释放和复用，从根源阻断地址重用） | **间接解决**（当前活跃线程仍可能观测到的节点绝不会被提前释放复用） |
| **解决 UAF（支持 `delete` 归还 OS）？** | **否！** 必须搭配**类型稳定内存池（Type-Stable Free-List）**，节点内存永不归还 OS，且需小心 `tag` 与回收解耦 | **是！** 未被任何线程 HP 保护的退役节点可直接调用 `delete` 安全释放归还 OS | **是！** 当所有活跃线程的局部 epoch 均越过某 limbo 列表的退役 epoch 后，批量 `delete` |
| **读/遍历路径屏障开销** | 极低（无需每步屏障），但 CAS 本身为 128 位 `LOCK CMPXCHG16B`（不支持所有早期/部分架构） | **高**：遍历每跳到一个新节点都需写 `HP` + **全屏障（StoreLoad `MFENCE`）** + 重读校验 | **极低**：仅在每次数据结构 API 入口/出口执行一次 epoch 登记（`O(1)` 摊销，遍历过程零屏障！） |
| **停滞/崩溃线程导致的内存上限** | 无界泄漏（若使用永不回收池）或受池上限约束 | **严格有界：$O(T \cdot K)$**（$T$ 为线程数，$K$ 为每线程 HP 数，单线程挂起至多滞留 $K$ 个节点） | **无界内存增长（Non-Robust）！** 任意一个线程在操作中途被 OS 长时间挂起，会钉死全局纪元，导致整个系统无法回收任何新退役节点直至 OOM |
| **典型应用场景** | 固定容量对象池无锁栈（Treiber Stack）、内核无锁 Free-List | 通用高可靠并发库（如 Folly `hazptr`）、容忍任意线程休眠的长链无锁结构 | 极致吞吐内存数据库、Rust `crossbeam-epoch`、短临界区高并发哈希表/跳表（配合 QSBR） |

```text
=== 三种机制的时间轴对比（以单次遍历访问节点 N1 -> N2 -> N3 为例）===

[1] DWCAS (仅防 ABA，需类型稳定池):
    load(top) -> read(N1->next) -> LOCK CMPXCHG16B({top, tag}, {new_top, tag+1})
    * 注意：若 N1 被 munmap，read(N1->next) 仍会崩溃!

[2] Hazard Pointers (逐节点护航，内存严格有界):
    HP[t]=N1 -> [MFENCE] -> verify(top==N1) -> read(N1->next)
    HP[t]=N2 -> [MFENCE] -> verify(N1->next==N2) -> read(N2->next) ...
    * 优点：某线程挂起在 N1，其他线程照常回收 N2, N3, ..., N1000000!

[3] Epoch-Based Reclamation (操作级批量护航，极高吞吐):
    enter_epoch(e) [1次屏障] -> read N1 -> read N2 -> read N3 -> exit_epoch()
    * 当所有活跃线程均离开 epoch e-2 时，批量 delete limbo[e-2] 全部节点!
    * 风险：某线程在 enter_epoch(e) 后被挂起，limbo[e], limbo[e+1], ... 持续膨胀!
```

---

## 六、真实硬件性能特征与工程选型指南（Slides 38–41）

<div class="callout" markdown="1">
**工程选型铁律（结合 Hunt 2011 评测与 Slide 39–40）**
1. **独占机器的计算密集型应用**（HPC 科学计算、离线渲染、批处理分析）：线程数等于物理核数、几乎无 OS 抢占与缺页停顿，**设计精良的细粒度锁（或分片锁 / Reader-Writer 锁 / 线程局部聚合）常常在延迟、吞吐和能效上全面击败无锁数据结构**，且代码维护成本低一个数量级。
2. **多租户 / 实时 / 操作系统内核 / 异步信号处理场景**：只要存在超额订阅（Oversubscription）、不可预测的缺页中断、中断上下文访问或优先级抢占，锁的阻塞特性就会触发灾难性的尾延迟（P99/P999 飙升与锁护航），此时**无锁结构（搭配 EBR 或 Hazard Pointers）**才是不可替代的工程解法。
3. **现代弱序 CPU（ARMv8 / Apple Silicon / RISC-V）的内存序陷阱**：本讲大多数幻灯片为聚焦算法逻辑而假设顺序一致性（SC）。落地到 C++11/17/20 生产代码时，SPSC 队列至少要求生产者在更新 `tail` 时使用 `memory_order_release`、消费者读取 `tail` 时使用 `memory_order_acquire`；Hazard Pointers 的“写 `hazard` 后重读 `top`”在 x86-TSO 上也会因 **Store Buffer 写-读重排** 而失效，必须使用 `memory_order_seq_cst`（或显式 `atomic_thread_fence(memory_order_seq_cst)`）！
</div>

![Slide 41：延伸阅读经典论文（Michael & Scott 1996 无锁队列、Harris 2001 无锁链表）与并发编程常见陷阱资料](/assets/images/17_lockfree_s41.png)

---

## 七、深度推导与自测思考题

{% details 思考题 1：Slide 21 课堂挑战（手递手锁 `insert()` 优化）与 Slide 23 BST 细粒度锁的隐藏死锁陷阱 %}

**问题**：
1. 在 Slide 21 的手递手有序链表 `insert(List* list, int value)` 实现中，能否做进一步优化以减少锁竞争与加锁次数？
2. 在 Slide 23 的课后练习中，如果将手递手锁（先锁父节点，再锁子节点，再释放父节点）直接照搬到支持 `insert` 和 `delete` 的**二叉搜索树（BST）**上，哪一种操作边界会破坏原有的简洁性甚至引入数据竞争或死锁？

**深度解答**：

1. **Slide 21 `insert()` 的两项核心优化**：
   - **优化 A（消除 `list->lock` 全局热点）**：在 `List` 初始化时分配一个永不删除的**哨兵头节点**（`head->value = INT_MIN`）。这样“在表头之前插入”和“删除表头”的特殊分支完全消失，所有线程进入 `insert()`/`delete()` 时不再需要争抢 `list->lock`，直接 `lock(list->head->lock)` 即可（进一步地，若使用不可变哨兵，锁争用从 2 把锁降为 1 把）。
   - **优化 B（`insert()` 终点无需持有 `cur->lock` 来执行链接）**：在 `insert()` 找到插入点（即 `cur == NULL || cur->value > value`）时，`insert()` **唯一修改的共享字段是 `prev->next`**，并不修改 `cur` 的任何字段。并且，只要当前线程持有 `prev->lock`，任何其他线程试图 `delete(cur)` 都必须先获取 `cur` 的前驱（也就是 `prev`）的锁——因此**持有 `prev->lock` 本身就已经阻止了 `cur` 被并发删除**！据此，在跳出 `while` 循环准备执行 `n->next = cur; prev->next = n;` 之前就可以提前释放 `cur->lock`（允许下游线程并发遍历或修改 `cur` 之后的子树），甚至更进一步，若链表节点 `value` 字段为不可变（immutable），在只读阶段只需在确认移动窗口时配合锁耦合，或直接演进为 **Lazy Synchronization**（使用 `marked` 标志位彻底消除遍历期加锁）。

2. **Slide 23 BST 细粒度锁的隐藏陷阱（双子节点删除）**：
   - 对于 BST 的 `insert()` 与仅含 0 或 1 个子节点的 `delete()`，自顶向下的父-子手递手锁（Parent-to-Child Lock Coupling）遵循树的层次严格偏序，天然无死锁。
   - **真正的陷阱出现在删除同时拥有左右两棵子树的节点 `target` 时**：标准 BST 删除需要寻找 `target` 的**中序后继 `succ`**（右子树的最左节点），将 `succ->value` 拷贝覆盖 `target->value`，然后摘除 `succ` 节点。
   - 此时线程必须**在整个寻找 `succ` 的长路径过程中一直握住 `target->lock`**（防止其他线程删除 `target` 或改写 `target`），同时向下依次手递手加锁直至锁定 `succ_parent` 和 `succ`（一共同时持有最多 3 把锁：`target`、`succ_parent`、`succ`）。
   - **为何仍可保住无死锁？** 因为 `succ` 严格位于 `target` 的真子树中，按“树深度严格递增”的偏序 `depth(target) < depth(succ_parent) < depth(succ)` 加锁依然无环。但如果有人错误地试图先释放 `target->lock`、找到 `succ` 后再回头重新锁定 `target`，就会立刻产生反向锁依赖而引发**死锁**！更棘手的是，若并发有其他线程在 `target` 之上执行旋转（如 AVL/红黑树），则自顶向下偏序本身都会被破坏。

{% enddetails %}

{% details 思考题 2：审计 Slide 35 简化版 Hazard Pointer 代码中的隐蔽 Use-After-Free 竞态漏洞 %}

**问题**：
观察 Slide 35 教学代码中的 `pop()` 片段：
```cpp
old.top = s->top;
if (old.top == NULL) return NULL;
hazard = old.top;
Stack new_stack;
new_stack.top = old.top->next;   // <-- 这里安全吗？
```
请构造一个精确的双线程执行交错，证明上述代码**依然可能发生 Use-After-Free（访问已 `delete` 的内存）**，并给出使用 C++11 `std::atomic` 内存序修复后的完整协议。

**深度解答**：

**1. 精确 UAF 失效交错轨迹**：
假设当前栈顶为节点 `A`（`s->top == A`），线程 $T_1$ 的 `retireList` 已满（`retireListSize == THRESHOLD`）：

```text
时刻 t1:  T0 读取 old.top = s->top (得到 A)，但尚未执行 `hazard = old.top`!
          此时全局视角: HP[T0] == NULL。

时刻 t2:  T1 并发执行完整的 pop():
          - 读 old.top = A, 设 HP[T1] = A
          - DWCAS(&s->top, A, B) 成功! (A 已从栈中摘除)
          - 调用 retire(A): 扫描所有线程的 hazard 指针数组。
            此时 HP[T0] 仍为 NULL! T1 判定“没有任何线程引用 A”，
            直接执行 `delete A`（物理释放内存）!

时刻 t3:  T0 苏醒，执行 `hazard = old.top` (将已释放的野指针 A 写入 HP[T0]——为时已晚!)
时刻 t4:  T0 执行 `new_stack.top = old.top->next`  ==>  解引用已被 delete 的野内存 A! (UAF / SIGSEGV!)
```

即使在时刻 t3 之后、`T0` 提前执行了 `hazard = old.top`，在 **x86-TSO 或 ARM 弱序硬件**上，若未在 `hazard = old.top` 与重新读取 `s->top` 之间插入 **StoreLoad 内存屏障**，`hazard = old.top` 的写操作可能滞留在核心私有 Store Buffer 中尚未刷入全局缓存，导致 $T_1$ 扫描时依然读到 `HP[T0] == NULL` 并释放 `A`！

**2. 工业级正确协议（写入宣告 $\rightarrow$ StoreLoad 全屏障 $\rightarrow$ 二次校验 + 退出清理）**：

```cpp
int pop_safe(Stack* s, int tid) {
    while (true) {
        Node* old_top = nullptr;
        uint64_t old_count = 0;

        // 阶段 A：安全获取受 Hazard Pointer 保护的栈顶快照
        while (true) {
            TaggedPtr snap = s->head.load(std::memory_order_acquire);
            old_top = snap.ptr;
            old_count = snap.count;
            if (old_top == nullptr) {
                hp_table[tid].store(nullptr, std::memory_order_release);
                return EMPTY_SENTINEL;
            }
            // 1. 宣告危险指针（seq_cst 保证 StoreLoad 屏障，防止后续 load 越过 store 提前执行）
            hp_table[tid].store(old_top, std::memory_order_seq_cst);
            // 2. 二次校验：确认在宣告全局可见之后，old_top 依然在栈顶（尚未被 retire）
            TaggedPtr verify = s->head.load(std::memory_order_seq_cst);
            if (verify.ptr == old_top && verify.count == old_count) {
                break; // 此时 old_top 保证在 HP 清除前绝不会被任何线程 delete！
            }
            // 若校验失败，说明 old_top 可能已在宣告前被摘除，立即重新加载
        }

        // 阶段 B：安全解引用并尝试 DWCAS 提交
        TaggedPtr expected{old_top, old_count};
        TaggedPtr desired{old_top->next, old_count + 1};
        if (s->head.compare_exchange_strong(expected, desired,
                                            std::memory_order_acq_rel,
                                            std::memory_order_acquire)) {
            int value = old_top->value;
            // 3. 成功弹出后先清除自身 HP，再将节点交由 retire 延迟回收
            hp_table[tid].store(nullptr, std::memory_order_release);
            retire(old_top);
            return value;
        }
    }
}
```

**正确性证明核心**：在 `hp_table[tid].store(old_top, seq_cst)` 之后的二次校验若仍读到 `s->head == old_top`，由 `seq_cst` 全序性质可知：$T_0$ 的 `HP` 写入严格先于任何未来将 `old_top` 弹出并扫描 `hp_table` 的线程的扫描操作。因此任何试图 `delete old_top` 的线程必将观测到 `hp_table[tid] == old_top` 并跳过释放，UAF 被彻底杜绝！

{% enddetails %}

{% details 思考题 3：CAS 循环的进展级别分类（Slide 7）与 Michael-Scott 队列 `dequeue` 的滞后尾指针边界追踪 %}

**问题**：
1. 针对 Slide 7 的课堂练习，写出基于 `atomicCAS` 的 `atomic_increment(int* addr, int x)`，并判断它属于 **Wait-Free**、**Lock-Free** 还是 **Obstruction-Free**？它与硬件原生 `LOCK XADD`（`__sync_fetch_and_add`）在进展保证级别上有何本质区别？
2. 在 Michael-Scott 队列的 `dequeue()` 中，当观测到 `head == tail` 且 `head->next != NULL` 时，为什么**不能**直接跳过 `tail` 更新、直接去 `CAS(&q->head, head, next)` 出队返回？请构造精确的崩溃交错。

**深度解答**：

**1. 基于 CAS 的 `atomic_increment` 及其进展级别**：

```cpp
int atomic_increment(int* addr, int x) {
    int old = *addr;
    while (atomicCAS(addr, old, old + x) != old) {
        old = *addr;
    }
    return old; // fetch-and-add 语义：返回递增前的旧值
}
```

- **进展保证分类**：该 CAS 循环是严格 **Lock-Free（无锁）**，但**不是 Wait-Free（无等待）**！
  - **为何是 Lock-Free？** 每次线程 $T_i$ 的 `atomicCAS` 失败，唯一原因必然是内存中 `*addr` 的值已被另一个线程 $T_j$ 成功修改——即 $T_j$ 必然取得了系统级进展。因此全系统不可能停滞。
  - **为何不是 Wait-Free？** 若其余线程持续高速执行 `atomic_increment`，每次恰好抢在 $T_i$ 的 CAS 之前改写 `*addr`，则理论上 $T_i$ 可以无限次失败而陷入**饥饿（Starvation）**，不存在有限步完成上界。
- **与硬件原生 `LOCK XADD` 的本质差异**：单条硬件原子指令 `LOCK XADD`（被公平的缓存一致性仲裁器在有限周期内授予缓存行所有权后一次执行完毕，无需重试循环）提供的是 **Wait-Free** 进展保证，在高争用下无 CAS 失败重试风暴。

**2. Michael-Scott `dequeue()` 若在 `head == tail && next != NULL` 时不协助推进 `tail` 的灾难交错**：

假设初始队列为空：`head == tail == D`，`D->next == NULL`。

```text
时刻 t1:  T1 执行 enqueue(42) 完成 Step 1: CAS(&D->next, NULL, N1(42)) 成功，
          但 T1 在 Step 2 更新 tail 前挂起!
          当前状态:  head --> [D] ---> [N1(42) | next=NULL]
                     tail --> [D]

时刻 t2:  假设 T2 执行错误的 dequeue()：看到 D->next == N1 != NULL，
          没有先帮 T1 推进 tail，而是直接 CAS(&q->head, D, N1) 并 retire/delete(D)!
          此时灾难状态:
                     tail --> [D (已被摘除并释放!)]
                     head --> [N1(42) | next=NULL]
          >>> 队列的核心结构不变量“从 head 出发必须可达 tail”已被彻底破坏！

时刻 t3:  T3 执行 enqueue(99)：读到滞留在已释放节点 D 上的 tail，
          尝试在已脱离主链表的 D 之后追加节点（或解引用野指针 D->next 崩溃）!
          从此之后所有新入队的元素全部丢失在断链的 D 上，与 head 完全脱节！
```

**结论**：`dequeue()` 在检测到 `head == tail && next != NULL` 时，必须先执行 `CAS(&q->tail, tail, next)` 将 `tail` 推至 `N1` 再继续循环，确保 `head` 永远不会越过 `tail`，从数学上维持“队列为从 `head` 指向 `tail` 的单向连通链”这一根本不变量。

{% enddetails %}
