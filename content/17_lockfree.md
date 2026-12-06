本讲（CMU 15-418 / 15-618 Fall 2026, Lecture 17）系统探讨多核并发程序设计中的两大核心主题：**细粒度同步与细粒度锁（Fine-grained Synchronization & Fine-grained Locking）**，以及**无锁并发数据结构编程（Lock-free Programming）**。内容从硬件原子指令（CUDA、GCC Builtins、C++11 `std::atomic<T>` 与 x86 `LOCK` 前缀）出发，依次剖析有序链表的全局粗粒度锁、手递手（Hand-over-Hand）细粒度锁、乐观与惰性同步机制、非阻塞进展保证（Wait-Free / Lock-Free / Obstruction-Free）、单生产者单消费者（SPSC）有界/无界无锁队列、Treiber 无锁栈、Michael-Scott 多生产者多消费者无锁队列、Harris 无锁链表删除标记机制，以及 ABA 问题与安全内存回收（双宽 CAS 与 Hazard Pointers）。

---

## 一、今日主题与锁的开销问题（Slides 1–3）

### 1.1 课程议题（Slide 2）

- **细粒度同步（Fine-grained Synchronization）**
- **细粒度锁（Fine-grained Locking）**
- **无锁编程（Lock-free Programming）**

### 1.2 锁带来的问题（Slide 3）

在多线程程序中，使用传统的互斥锁保护共享数据会带来显著的开销与粒度权衡问题：

- **锁的体积可能很大且开销昂贵（Locks can be big and expensive）**：
  - 实现并获取/释放**一把锁**本身需要多少条原子操作指令？
  - **多大范围的数据**才值得配一把独立的锁？
- **硬件原子操作的“寒武纪大爆发”（“Cambrian explosion” of atomics）**：
  - 现代处理器直接提供了丰富的复杂指令集（CISC）风格的原子读-改-写指令。
  - 主流编程语言与编译器也提供了对原子操作的直接语言级支持，使得开发者无需构造完整互斥锁即可对单个内存单元实施原子更新。

---

## 二、硬件与语言级原子操作原语（Slides 4–9）

### 2.1 CUDA 7 原子操作示例（Slide 4）

GPU 架构（如 CUDA 7）提供了涵盖算术、交换、极值、循环计数、比较交换与按位逻辑运算的完整硬件原子函数族（此处省略了额外的 64 位与 `unsigned int` 重载版本）：

```cpp
int          atomicAdd(int* address, int val);
float        atomicAdd(float* address, float val);
int          atomicSub(int* address, int val);
int          atomicExch(int* address, int val);
float        atomicExch(float* address, float val);
int          atomicMin(int* address, int val);
int          atomicMax(int* address, int val);
unsigned int atomicInc(unsigned int* address, unsigned int val);
unsigned int atomicDec(unsigned int* address, unsigned int val);
int          atomicCAS(int* address, int compare, int val);
int          atomicAnd(int* address, int val);  // bitwise
int          atomicOr(int* address, int val);   // bitwise
int          atomicXor(int* address, int val);  // bitwise
```

### 2.2 GCC 原子内建函数（Slide 5）

GCC 提供了一组 `__sync_*` 原子内建函数（Builtins），分为“先取旧值再运算（`fetch_and_op`）”与“先运算再取新值（`op_and_fetch`）”两类，其中 `type` 可以是 `(unsigned) char`、`short`、`int` 或 `long`：

```c
type __sync_fetch_and_add  (type *ptr, type value, ...)
type __sync_fetch_and_sub  (type *ptr, type value, ...)
type __sync_fetch_and_or   (type *ptr, type value, ...)
type __sync_fetch_and_and  (type *ptr, type value, ...)
type __sync_fetch_and_xor  (type *ptr, type value, ...)
type __sync_fetch_and_nand (type *ptr, type value, ...)

type __sync_add_and_fetch  (type *ptr, type value, ...)
type __sync_sub_and_fetch  (type *ptr, type value, ...)
type __sync_or_and_fetch   (type *ptr, type value, ...)
type __sync_and_and_fetch  (type *ptr, type value, ...)
type __sync_xor_and_fetch  (type *ptr, type value, ...)
type __sync_nand_and_fetch (type *ptr, type value, ...)
```

![Slide 5：GCC 原子内建函数族（__sync_fetch_and_* 与 __sync_*_and_fetch）清单，支持有符号/无符号 char、short、int 与 long 类型](/assets/images/17_lockfree_s05.png)

### 2.3 C++11 `std::atomic<T>`（Slide 6）

C++11 标准库引入了 `std::atomic<T>` 模板类，为跨平台无锁编程奠定了标准化基础：

- **完整对象的原子访问**：提供针对整个对象的原子读（read）、原子写（write）以及原子读-改-写（read-modify-write，RMW）操作。
  - 若 `T` 为基本类型，其原子性可高效映射到处理器原生原子指令；若 `T` 为较大自定义结构体，底层可能退化为通过内部互斥锁（mutex）模拟。
- **内存序语义（Memory Ordering Semantics）**：规范原子操作之前与之后的访存指令的可见性与重排约束。
  - 默认采用**顺序一致性（Sequential Consistency，`std::memory_order_seq_cst`）**。
  - 更细粒度的内存序选项可查阅 `std::memory_order`。
- 在 C++ 中实现本讲的各类无锁编程思想时，`std::atomic<T>` 将是极其有用的基础设施。

```cpp
atomic<int> i;
i++; // atomically increment i
int a = i;
// do stuff
i.compare_exchange_strong(a, 10);   // if i has same value as a, set i to 10
bool b = i.is_lock_free();          // true if implementation of atomicity
                                    // is lock free
```

### 2.4 使用 `atomicCAS()` 构造任意原子 fetch-and-op（Slide 7）

**课堂练习**：如何仅用 `atomicCAS()` 构造任意原子读-改-写操作（例如 `atomic_max()`）？

`atomicCAS` 的原子逻辑语义及基于 CAS 循环构造 `atomic_max` 的实现如下：

```cpp
// atomicCAS:
// atomic compare and swap performs this logic atomically
int atomicCAS(int* addr, int compare, int val) {
    int old = *addr;
    *addr = (old == compare) ? val : old;
    return old;
}

void atomic_max(int* addr, int x) {
    int old = *addr;
    int new_val = max(old, x);
    while (atomicCAS(addr, old, new_val) != old) {
        old = *addr;
        new_val = max(old, x);
    }
}
```

> 注：原幻灯片代码中使用变量名 `new`（C++ 关键字，实际编译时应写为 `new_val`）。

**思考延伸**：如何用相同的 CAS 模式实现以下两个操作？

```cpp
int atomic_increment(int* addr, int x);   // for signed values of x
void lock(int* addr);
```

### 2.5 硬件如何保证这些操作的原子性？（Slides 8–9）

以 **x86 `LOCK` 前缀**为例，硬件通过缓存一致性协议与总线控制机制协同实现单地址原子性：

- **若目标内存位置已在缓存中（cached）**：缓存控制器会在整个原子读-改-写操作完成之前**锁定并保持（retain）该缓存行的独占权**（缓存锁，Cache Locking），期间不响应其他核的失效或读取请求。
- **若目标地址未被缓存（或跨越缓存行/不可缓存区域）**：
  - 在共享总线架构上，处理器拉高 `LOCK` 总线信号并**独占整个总线**直至操作完成（总线锁，Bus Locking）。
  - 在现代片上互连/目录架构上，处理器通常会对针对该缓存行的外部一致性请求返回 **NACK（否定应答）**，直至本地原子操作提交完成。
- **重要前提（N.B.）**：并发执行的原子操作所作用的地址范围**不能部分重叠（non-overlapping addresses）**（即需满足自然对齐）。

**“无锁（Lock-free）”的初步直觉（Slide 9）**：上述基于硬件原子指令与 CAS 循环的单位置操作，在软件层面均未持有任何互斥锁即可完成原子更新。

---

## 三、从单位置到多位置：并发有序链表与细粒度锁（Slides 10–23）

### 3.1 问题引入：对多个内存位置实施“原子化”（Slides 10–13）

真实数据结构通常横跨多个独立的内存位置——**如何保护整个数据结构的一致性？**

以一个**有序单链表（Sorted Linked List）**为例，观察多线程并发操作时可能出现的数据竞争（Slide 11）：

```cpp
struct Node {
    int value;
    Node* next;
};

struct List {
    Node* head;
};

void insert(List* list, int value) {
    Node* n = new Node;
    n->value = value;
    // assume case of inserting before head of
    // list is handled here (to keep slide simple)
    Node* prev = list->head;
    Node* cur = list->head->next;
    while (cur) {
        if (cur->value > value)
            break;
        prev = cur;
        cur = cur->next;
    }
    n->next = cur;
    prev->next = n;
}

void delete_node(List* list, int value) { // 原幻灯片函数名为 delete
    // assume case of deleting first element is
    // handled here (to keep slide simple)
    Node* prev = list->head;
    Node* cur = list->head->next;
    while (cur) {
        if (cur->value == value) {
            prev->next = cur->next;
            delete cur;
            return;
        }
        prev = cur;
        cur = cur->next;
    }
}
```

**并发插入失效场景追踪（Slides 12–13）**：

假设当前链表为 `3 -> 5 -> 10 -> 11 -> 18`：
- **Thread 1** 尝试执行 `insert(6)`，遍历后定位到 `prev = 5`、`cur = 10`，并令节点 `6->next = 10`。
- **Thread 2** 并发尝试执行 `insert(7)`，在 Thread 1 写入 `prev->next` 之前完成遍历，同样定位到相同的 `prev = 5`、`cur = 10`，并令节点 `7->next = 10`。
- **结果**：假设 Thread 1 先执行 `prev->next = 6`，随后 Thread 2 执行 `prev->next = 7` 将其覆盖。最终链表变为 `3 -> 5 -> 7 -> 10 -> 11 -> 18`，**节点 6 的插入彻底丢失（Lost Update）**并造成内存泄漏！

### 3.2 方案 1：单全局粗粒度锁（Slides 14–15）

最直接的同步方案是在 `List` 结构体中增加一把全局锁（Per-list lock），在每次 `insert` 与 `delete` 入口处加锁、退出时解锁（Slide 14）：

```cpp
struct Node {
    int value;
    Node* next;
};

struct List {
    Node* head;
    Lock  lock;
};

void insert(List* list, int value) {
    Node* n = new Node;
    n->value = value;
    lock(list->lock);
    // assume case of inserting before head of
    // list is handled here (to keep slide simple)
    Node* prev = list->head;
    Node* cur = list->head->next;
    while (cur) {
        if (cur->value > value)
            break;
        prev = cur;
        cur = cur->next;
    }
    n->next = cur;
    prev->next = n;
    unlock(list->lock);
}

void delete_node(List* list, int value) {
    lock(list->lock);
    // assume case of deleting first element is
    // handled here (to keep slide simple)
    Node* prev = list->head;
    Node* cur = list->head->next;
    while (cur) {
        if (cur->value == value) {
            prev->next = cur->next;
            delete cur;
            unlock(list->lock);
            return;
        }
        prev = cur;
        cur = cur->next;
    }
    unlock(list->lock);
}
```

**单全局锁的优缺点评估（Slide 15）**：
- **优点（Good）**：实现数据结构操作的正确互斥相对非常简单。
- **缺点（Bad）**：对整个数据结构的所有操作被**完全串行化（serialized）**，即使两个线程访问链表互不重叠的区域也无法并行，严重制约并行程序的可扩展性。

### 3.3 方案 2：“手递手”细粒度锁（Hand-over-Hand Locking / Lock Coupling，Slides 16–21）

为了允许线程在链表的不同区段并行推进，**方案 2** 为每个节点配备一把独立的锁。遍历时线程采取“**手递手（Hand-over-Hand）**”加锁策略：始终先获取下一个节点 `cur` 的锁，确认安全后再释放前驱节点 `old_prev` 的锁。

**并发删除执行演示（Slides 17–20）**：
在有序链表 `3 -> 5 -> 10 -> 11 -> 18` 上，**Thread 0** 执行 `delete(11)`，**Thread 1** 并发执行 `delete(10)`：
1. **Slide 17**：`T0` 沿链表从头开始依次手递手推进，最终同时持有节点 `10`（`T0 prev`）与节点 `11`（`T0 cur`）的锁，且已释放 `3` 和 `5` 的锁。
2. **Slide 18**：此时 `T1` 开始执行 `delete(10)`，能够并发获取节点 `3` 和 `5` 的锁，接着尝试获取节点 `10` 的锁并在此处短暂等待；与此同时，`T0` 修改 `10->next = 18`，将节点 `11` 摘除。
3. **Slide 19**：`T0` 释放节点 `10` 与 `11` 的锁并 `delete` 节点 `11`。随后 `T1` 立刻成功获取节点 `10` 的锁（此时 `T1` 同时持有 `5` 和 `10` 的锁）。
4. **Slide 20**：`T1` 将 `5->next` 指向 `10->next`（即 `18`），释放锁并删除节点 `10`。最终链表安全收敛为 `3 -> 5 -> 18`。

**手递手细粒度锁完整代码实现（Slide 21）**：

```cpp
struct Node {
    int value;
    Node* next;
    Lock* lock;
};

struct List {
    Node* head;
    Lock* lock;
};

void insert(List* list, int value) {
    Node* n = new Node;
    n->value = value;
    // assume case of insert before head handled
    // here (to keep slide simple)
    Node* prev, *cur;
    lock(list->lock);
    prev = list->head;
    cur = list->head->next;
    lock(prev->lock);
    unlock(list->lock);
    if (cur) lock(cur->lock);
    while (cur) {
        if (cur->value > value)
            break;
        Node* old_prev = prev;
        prev = cur;
        cur = cur->next;
        unlock(old_prev->lock);
        if (cur) lock(cur->lock);
    }
    n->next = cur;
    prev->next = n;
    unlock(prev->lock);
    if (cur) unlock(cur->lock);
}

void delete_node(List* list, int value) {
    // assume case of delete head handled here
    // (to keep slide simple)
    Node* prev, *cur;
    lock(list->lock);
    prev = list->head;
    cur = list->head->next;
    lock(prev->lock);
    unlock(list->lock);
    if (cur) lock(cur->lock);
    while (cur) {
        if (cur->value == value) {
            prev->next = cur->next;
            unlock(prev->lock);
            unlock(cur->lock);
            delete cur;
            return;
        }
        Node* old_prev = prev;
        prev = cur;
        cur = cur->next;
        unlock(old_prev->lock);
        if (cur) lock(cur->lock);
    }
    unlock(prev->lock);
}
```

> **课堂挑战（Slide 21）**：上述 `insert()` 的实现还有进一步优化的空间——具体可以如何改进？（提示：观察 `insert()` 中 `cur` 锁的持有必要性以及哑元头节点对 `list->lock` 的消除；详析见精学版习题一。）

### 3.4 细粒度锁的权衡与课程延伸（Slides 22–23）

**细粒度锁的收益、挑战与成本（Slide 22）**：
- **目标（Goal）**：在数据结构操作内部发掘并行度，降低对全局数据结构锁的争用。对于链表而言，单一全局锁过于保守，访问链表不同区段的操作本可并发执行。
- **挑战（Challenge）**：保证正确性十分棘手：
  - 精确判定哪些位置必须实施互斥保护。
  - **死锁（Deadlock）**：为何可以立刻断定上述手递手链表代码不会死锁？（因为所有线程均严格按照从表头到表尾的**全局一致偏序**获取节点锁，不可能形成循环等待环。）
  - **活锁（Livelock）**风险。
- **代价（Costs）**：
  - 遍历每前进一个节点都必须执行一次加锁与解锁：不仅增加了大量指令开销，而且**原本纯只读的遍历过程现在引入了频繁的内存写操作**（修改锁状态导致缓存行所有权在多核间剧烈乒乓迁移）。
  - **额外存储开销**：每个节点都需要保存一把锁。
  - **折中方案思考**：如何牺牲部分细粒度并行度来换取更低的同步与存储开销？（提示：这与任务粒度的选择问题本质相同——例如锁分段/条带锁 Lock Striping、读写锁，或下面介绍的乐观与惰性链表同步。）

**课程延伸：乐观同步与惰性同步链表（Optimistic & Lazy Synchronization，承接 Slide 22）**

在经典并发数据结构体系（Herlihy & Shavit）中，针对手递手锁“遍历每步都写锁内存”的瓶颈，存在两级经典演进方案：

1. **乐观同步（Optimistic Synchronization）**：
   - **遍历阶段完全不加锁**，自由沿 `next` 指针找到候选的 `prev` 与 `cur`。
   - 定位后仅对 `prev` 和 `cur` 加锁，随后执行**验证（`validate(prev, cur)`）**：从 `head` 重新无锁遍历，确认 `prev` 仍然从表头可达且 `prev->next == cur`。
   - 若验证通过则安全修改指针；若失败（说明遍历期间发生并发删改）则解锁并重试。
   - **权衡**：显著减少写内存与锁争用，但每次操作都需要遍历链表两次（查找 + 验证）。
2. **惰性同步（Lazy Synchronization）**：
   - 为每个节点增加一个布尔标记位 `bool marked`（标记节点是否已被**逻辑删除**）。
   - 删除操作先锁定 `prev` 与 `cur`，验证 `!prev->marked && !cur->marked && prev->next == cur`，随后将 `cur->marked = true`（逻辑删除），再修改 `prev->next = cur->next`（物理摘除）。
   - 如此一来，`validate()` 无需再从头二次遍历，只需 $O(1)$ 检查两个标志位与指针即可！同时，只读查询 `contains(value)` 可以做到**完全无锁且无等待（Wait-Free）**，直接遍历并检查 `cur->value == value && !cur->marked`。
   - 这一“逻辑删除标记 + 物理摘除分离”的思想，直接通向后文的 **Harris 无锁链表**。

**课后练习（Slide 23）**：为支持 `insert` 与 `delete` 的二叉搜索树（Binary Search Tree）设计并实现细粒度锁方案：

```cpp
struct Tree {
    Node* root;
};

struct Node {
    int value;
    Node* left;
    Node* right;
};

void insert(Tree* tree, int value);
void delete_node(Tree* tree, int value);
```

---

## 四、无锁数据结构与进展保证层级（Slides 24–26）

### 4.1 阻塞式算法的问题（Slide 25）

- **阻塞算法（Blocking Algorithm）**：允许单个线程无限期地阻止其他线程完成对共享数据结构的操作。
- **典型故障场景**：
  - Thread 0 获取了链表中某个节点的锁。
  - Thread 0 随即被操作系统调度换出（preempted / swapped out）、发生崩溃（crash），或因缺页中断（page fault）陷入极慢的路径。
  - 尽管 Thread 0 此刻并未积极推进对数据结构的修改，但**其他所有线程都被迫停滞，无法完成操作**。
- **关键结论**：凡是依赖锁的算法——**无论底层锁采用自旋（spinning）还是阻塞睡眠（pre-emption）实现**——本质上都属于阻塞式算法。

### 4.2 无锁算法的定义与进展保证谱系（Slide 26 及课程延伸）

- **无锁（Lock-free）定义（Slide 26）**：若一个非阻塞算法保证**在任意有限步内，系统中至少有一个线程能够取得进展（“系统级进展”，System-wide Progress）**，则称其为无锁算法。
  - 在无锁算法中，操作系统在任何不利时机抢占单个线程，都不可能阻塞系统中其余线程的进展。
  - **注意**：无锁定义**并不保证防止单个线程发生饥饿（starvation）**（例如某线程的 CAS 可能在持续争用下反复失败，只要每次失败都意味着另一个线程成功推进了状态）。

**课程延伸：非阻塞进展保证完整谱系（Progress Guarantees Hierarchy）**

在并发理论中，非阻塞算法按保证强度由强到弱分为三个严格层级：

| 进展保证级别 | 严格定义 | 单线程饥饿 | 抢占容错性 | 典型代表 |
| :--- | :--- | :--- | :--- | :--- |
| **无等待（Wait-Free）** | **每一个**线程都保证在有限步内完成其操作，不受其他线程调度速度影响 | 不可能饥饿 | 最强 | 硬件 `fetch_and_add`、Lazy List 的 `contains()`、单生产者单消费者（SPSC）队列 |
| **无锁（Lock-Free）** | 只要系统中有线程在执行，**至少有一个**线程在有限步内完成操作（系统级吞吐有保障） | 个别线程可能因 CAS 反复失败而饥饿 | 强（任意线程挂起不阻塞全局） | Treiber 栈、Michael-Scott 队列、Harris 无锁链表 |
| **无障碍（Obstruction-Free）** | 仅保证当一个线程**独自运行**（无其他并发线程干扰）时，能在有限步内完成操作 | 高争用下可能出现活锁 | 弱于无锁（需配合竞争管理器） | 某些简化软件事务内存（STM）、双端队列的弱化变体 |
| **阻塞（Blocking）** | 允许持锁线程无限期阻塞其他线程 | 可能死锁/饥饿/护航 | 弱（持锁者挂起导致全局停顿） | 粗粒度锁、手递手锁、乐观锁 |

---

## 五、单读者单写者（SPSC）无锁队列（Slides 27–29）

> 以下实现均暂时假设运行在**顺序一致（Sequentially Consistent）**内存模型之上（在现代弱序硬件上需配合恰当的内存屏障或 C++11 `std::atomic<>`）。

### 5.1 单读者单写者有界队列（Slide 27）

当且仅有两个线程并发访问队列（一个生产者、一个消费者）时，双方无需使用锁或任何阻塞等待：队列满时 `push` 返回 `false`，队列空时 `pop` 返回 `false`。

```cpp
struct Queue {
    int data[N];
    int head;   // head of queue
    int tail;   // next free element
};

void init(Queue* q) {
    q->head = q->tail = 0;
}

// return false if queue is full
bool push(Queue* q, int value) {
    // queue is full if tail is element before head
    if (q->tail == MOD_N(q->head - 1))
        return false;
    q->data[q->tail] = value;   // 原幻灯片写作 q.data[q->tail]
    q->tail = MOD_N(q->tail + 1);
    return true;
}

// returns false if queue is empty
bool pop(Queue* q, int* value) {
    // if not empty
    if (q->head != q->tail) {
        *value = q->data[q->head];
        q->head = MOD_N(q->head + 1);
        return true;
    }
    return false;
}
```

### 5.2 单读者单写者无界队列（Slides 28–29）

来源：*Dr. Dobb's Journal*。核心设计不变量如下：
- `tail` 指向**最近加入的最后一个元素**。
- `head` 指向**队首有效元素之前的哨兵节点（dummy node）**。
- **内存分配与释放完全由同一线程（生产者）负责**：通过额外的 `reclaim` 指针惰性回收已被消费者越过的历史节点，彻底规避跨线程释放的竞争。

```cpp
struct Node {
    Node* next;
    int value;
};

struct Queue {
    Node* head;
    Node* tail;
    Node* reclaim;
};

void init(Queue* q) {
    q->head = q->tail = q->reclaim = new Node;
}

void push(Queue* q, int value) {
    Node* n = new Node;
    n->next = NULL;
    n->value = value;
    q->tail->next = n;
    q->tail = q->tail->next;
    while (q->reclaim != q->head) {
        Node* tmp = q->reclaim;
        q->reclaim = q->reclaim->next;
        delete tmp;
    }
}

// returns false if queue is empty
bool pop(Queue* q, int* value) {
    if (q->head != q->tail) {
        *value = q->head->next->value;
        q->head = q->head->next;
        return true;
    }
    return false;
}
```

**执行状态逐步追踪（Slide 29）**：
1. **初始状态**：仅存在一个哑元节点 `D`，`head = tail = reclaim = D`。
2. **`push(3)`、`push(10)`**：链表变为 `D -> [3] -> [10]`；`head, reclaim` 仍在 `D`，`tail` 指向 `[10]`。
3. **`pop()`（返回 `3`）**：读取 `head->next->value` 即 `3`，`head` 前移至 `[3]`；`reclaim` 仍停留在 `D`，`tail` 指向 `[10]`。
4. **`pop()`（返回 `10`）**：读取 `head->next->value` 即 `10`，`head` 前移至 `[10]`；此时 `head == tail`，`reclaim` 仍在 `D`。
5. **`pop()`（返回 `false`）**：因 `head == tail`，判定队列为空。
6. **`push(5)`（触发回收）**：追加 `[5]` 使 `tail` 指向 `[5]`；随后 `while (reclaim != head)` 循环依次释放节点 `D` 与节点 `[3]`，最终 `reclaim` 追上 `head`（均指向 `[10]`，即当前的新哑元哨兵节点）。

---

## 六、Treiber 无锁栈、ABA 问题与安全内存回收（Slides 30–35）

### 6.1 无锁栈初版（Treiber Stack，Slide 30）

**核心思想**：只要没有其他线程修改栈顶，当前线程的修改就可以直接通过 CAS 提交。与前文细粒度锁方案的本质区别在于：之前线程需锁定数据结构的局部区域，而此处线程**完全不持有任何锁**。

```cpp
struct Node {
    Node* next;
    int value;
};

struct Stack {
    Node* top;
};

void init(Stack* s) {
    s->top = NULL;
}

void push(Stack* s, Node* n) {
    while (1) {
        Node* old_top = s->top;
        n->next = old_top;
        if (compare_and_swap(&s->top, old_top, n) == old_top)
            return;
    }
}

Node* pop(Stack* s) {
    while (1) {
        Node* old_top = s->top;
        if (old_top == NULL)
            return NULL;
        Node* new_top = old_top->next;
        if (compare_and_swap(&s->top, old_top, new_top) == old_top)
            return old_top;
    }
}
```

### 6.2 ABA 问题（Slide 31）

上述看似简洁的初版无锁栈在节点地址被复用时存在致命的 **ABA 问题**。假设 `A`、`B`、`C`、`D` 分别表示栈节点的内存地址，初始栈为 `top -> A -> B -> C`：

1. **Thread 0** 开始 `pop()`，读得局部变量 `old_top = A`，`new_top = B`，随即在执行 CAS 前被抢占暂停。
2. **Thread 1** 并发执行：
   - 调用并完成 `pop()`，返回节点 `A`（栈变为 `top -> B -> C`）。
   - 修改节点 `A`（例如 `A->value = 42`）。
   - 调用并完成 `push(D)`（栈变为 `top -> D -> B -> C`）。
   - 再次调用并完成 `push(A)`（栈变为 `top -> A -> D -> B -> C`）。
3. **Thread 0** 恢复执行，调用 `compare_and_swap(&s->top, A, B)`：由于此时 `s->top` 的地址值恰好又等于 `A`，**CAS 竟然成功了！**
4. Thread 0 将 `s->top` 错误地置为 `B` 并返回 `A`，栈变为 `top -> B -> C`——**节点 `D` 凭空消失，栈结构彻底损坏！**

### 6.3 使用弹出计数器与双宽 CAS 解决 ABA 问题（Slides 32–33）

为防止 ABA 误判，在 `Stack` 中维护一个单调递增的弹出操作计数器 `pop_count`，每次 `pop` 使用**双比较交换（DCAS / Double-Word CAS）**同时检验 `top` 指针与 `pop_count` 是否均未变化（Slide 32）：

```cpp
struct Node {
    Node* next;
    int value;
};

struct Stack {
    Node* top;
    int pop_count;
};

void init(Stack* s) {
    s->top = NULL;
    s->pop_count = 0;
}

void push(Stack* s, Node* n) {
    while (1) {
        Node* old_top = s->top;
        n->next = old_top;
        if (compare_and_swap(&s->top, old_top, n) == old_top)
            return;
    }
}

Node* pop(Stack* s) {
    while (1) {
        int pop_count = s->pop_count;
        Node* top = s->top;
        if (top == NULL)
            return NULL;
        Node* new_top = top->next;
        // test to see if either have changed (return true if no changes)
        if (double_compare_and_swap(&s->top,       top,       new_top,
                                    &s->pop_count, pop_count, pop_count+1))
            return top;
    }
}
```

- 除版本号计数器外，也可以通过特定的节点内存分配与元素复用策略来规避 ABA 问题。

**x86 架构上的宽比较交换指令（Slide 33）**：
- x86 并不原生支持针对两个任意独立地址的通用“双比较交换（DCAS）”，但提供了**宽比较交换（Double-Width CAS, DWCAS）**指令。
- 只需保证 `Stack` 结构体中的 `top` 与 `pop_count` 字段在**内存中连续紧邻（contiguous in memory）**，即可直接利用单条宽 CAS 指令原子更新整个结构体：
  - **`cmpxchg8b`**（“compare and exchange eight bytes”）：原子比较并交换两个 32 位值（共 8 字节）。
  - **`cmpxchg16b`**（“compare and exchange 16 bytes”）：原子比较并交换两个 64 位值（共 16 字节）。

![Slide 33：x86 宽比较交换指令 cmpxchg8b（8 字节，用于两个 32 位值）与 cmpxchg16b（16 字节，用于两个 64 位值）说明](/assets/images/17_lockfree_s33.png)

### 6.4 另一大隐患：访问已释放内存（Use-After-Free，Slide 34）

如果栈的 `pop()` 接口不仅弹出节点，还负责 `delete` 节点并返回 `int value`，将立刻暴露出**悬空指针解引用（Use-After-Free）**漏洞：

```cpp
struct Node {
    Node* next;
    int value;
};

struct Stack {
    Node* top;
    int pop_count;
};

void init(Stack* s) {
    s->top = NULL;
}

void push(Stack* s, int value) {
    Node* n = new Node;
    n->value = value;
    while (1) {
        Node* old_top = s->top;
        n->next = old_top;
        if (compare_and_swap(&s->top, old_top, n) == old_top)
            return;
    }
}

int pop(Stack* s) {
    while (1) {
        Stack old;
        old.pop_count = s->pop_count;
        old.top = s->top;
        if (old.top == NULL)
            return NULL;
        Stack new_stack;
        new_stack.top = old.top->next;      // <-- BUG: old.top 可能已被弹出它的线程释放!
        new_stack.pop_count = old.pop_count+1;
        if (doubleword_compare_and_swap(s, &old, new_stack)) {
            int value = old.top->value;
            delete old.top;
            return value;
        }
    }
}
```

当线程 A 读取 `old.top` 后、尚未执行 `old.top->next` 时，若线程 B 并发弹出了同一个节点并执行 `delete`，线程 A 随即对 `old.top->next` 的解引用将访问已释放内存，触发段错误或静默数据损坏！

### 6.5 险象指针（Hazard Pointers，Slide 35）

**核心机制**：在确认所有其他线程都不再持有某节点的引用之前，**延迟释放（retire）该节点**。每个线程维护：
- 一个线程局部的 **`hazard` 指针**：向所有其他线程宣告“本线程当前正在访问此节点，禁止释放”。
- 一个线程局部的 **`retireList` 列表**：暂存本线程已逻辑移除、等待安全回收的节点；当列表长度超过 `THRESHOLD` 时，扫描所有线程的 `hazard` 指针，仅真正 `delete` 未被任何线程标记为危险的节点。

```cpp
struct Node {
    Node* next;
    int value;
};

struct Stack {
    Node* top;
    int pop_count;
};

// per thread ptr (node that cannot be deleted since the thread is accessing it)
Node* hazard;
// per-thread list of nodes thread must delete
Node* retireList;
int   retireListSize;

void init(Stack* s) {
    s->top = NULL;
}

void push(Stack* s, int value) {
    Node* n = new Node;
    n->value = value;
    while (1) {
        Node* old_top = s->top;
        n->next = old_top;
        if (compare_and_swap(&s->top, old_top, n) == old_top)
            return;
    }
}

int pop(Stack* s) {
    while (1) {
        Stack old;
        old.pop_count = s->pop_count;
        old.top = s->top;
        if (old.top == NULL) return NULL;
        hazard = old.top;
        Stack new_stack;
        new_stack.top = old.top->next;
        new_stack.pop_count = old.pop_count+1;
        if (doubleword_compare_and_swap(s, &old, new_stack)) {
            int value = old.top->value;
            retire(old.top);
            return value;
        }
        hazard = NULL;
    }
}

// delete nodes if possible
void retire(Node* ptr) {
    push(retireList, ptr);
    retireListSize++;
    if (retireListSize > THRESHOLD) {
        for (each node n in retireList) {
            if (n not pointed to by any thread's hazard pointer) {
                remove n from list;
                delete n;
            }
        }
    }
}
```

> 注：Slide 35 为教学简化版本，工业级 Hazard Pointer 实现必须在写入 `hazard = old.top` 并施加 StoreLoad 内存屏障后**再次校验 `s->top == old.top`**，且在返回前清除 `hazard = NULL`（详析见精学版习题二）。

---

## 七、无锁链表与多生产者多消费者队列（Slides 36–37 及文献延伸）

### 7.1 仅支持插入的无锁链表（Slide 36）

假设链表**仅支持插入操作（不含删除）**，在指定节点 `after` 之后插入新节点的无锁实现十分简洁：

```cpp
struct Node {
    int value;
    Node* next;
};

struct List {
    Node* head;
};

// insert new node after specified node
void insert_after(List* list, Node* after, int value) {
    Node* n = new Node;
    n->value = value;
    // assume case of insert into empty list handled
    // here (keep code on slide simple for class discussion)
    Node* prev = list->head;
    while (prev->next) {
        if (prev == after) {
            while (1) {
                Node* old_next = prev->next;
                n->next = old_next;
                if (compare_and_swap(&prev->next, old_next, n) == old_next)
                    return;
            }
        }
        prev = prev->next;
    }
}
```

**相较于细粒度锁实现的优势**：
- 没有任何加锁/解锁开销；
- 没有任何每节点的锁存储开销。

### 7.2 无锁链表删除的复杂性与 Harris 标记位算法（Slide 37 及文献延伸）

一旦需要同时支持**无锁删除**，链表结构便会急剧复杂化（Slide 37）：
- **竞态失效场景**：考虑链表 `A -> B -> C -> D`。一个线程并发删除 `B`（对 `A->next` 执行 CAS，将其从 `B` 改为 `C`），与此同时另一个线程在 `B` 之后插入新节点 `E`（对 `B->next` 执行 CAS，将其从 `C` 改为 `E`，且 `E->next = C`）。
- **灾难后果**：由于两个 CAS 操作作用于**两个不同的内存地址**（`&A->next` 与 `&B->next`），**两条 CAS 会双双成功**！最终结果是 `A` 直接指向 `C`，而被摘除的 `B` 指向 `E`——新节点 `E` 虽然 `insert` 返回成功，却早已脱离主链表、彻底丢失！

![Slide 37：无锁链表并发删除与插入竞态示意图——CAS 对 A->next（删除 B）与 CAS 对 B->next（在 B 后插入 E）同时成功，导致 B 指向 E 但 B 已不在链表中](/assets/images/17_lockfree_s37.png)

**延伸文献解析（对应 Slide 37 & Slide 41 推荐文献）**：

1. **Harris (2001) 无锁链表（逻辑删除标记位算法）**：
   - *A Pragmatic Implementation of Non-Blocking Linked-Lists*（另见 Fomitchev 2004 跳表与链表）。
   - **核心解法**：利用指针内存对齐的特性，借用每个节点 `next` 指针的**最低有效位（LSB）**作为“逻辑删除标记位（Mark Bit）”。
   - 删除节点 `B` 拆分为两步原子操作：
     1. **逻辑删除（Logical Deletion）**：使用 CAS 原子地将 `B->next` 从 `C` 更新为 `mark(C)`（将最低位置 `1`）。一旦成功，`B->next` 变为逻辑冻结状态，任何试图在 `B` 后插入 `E` 的线程执行 `CAS(&B->next, C, E)` 时都会因期望值（未标记的 `C`）不匹配而**必然失败**，并转而重试！
     2. **物理摘除（Physical Deletion）**：使用 CAS 将 `A->next` 从 `B` 更新为 `C`。即便执行删除的线程在第一步后被抢占，后续任意遍历到已标记节点 `B` 的线程都会主动协助（Help）执行物理摘除，确保全局无锁进展。
2. **Michael & Scott (1996) 多读者/多写者无锁队列**：
   - *Simple, Fast and Practical Non-Blocking and Blocking Concurrent Queue Algorithms*（Slide 41 推荐阅读）。
   - **核心设计**：保留一个永不被移空的**哑元哨兵节点（Dummy Sentinel Node）**作为 `head`，从而解耦 `enqueue` 与 `dequeue` 争用；`enqueue` 分两步 CAS 完成（先链接 `tail->next = new_node`，再推进 `tail = new_node`）；若线程观测到 `tail` 滞后（即 `tail->next != NULL`），立即通过**协作帮助机制（Helping）**替停滞的线程执行 CAS 推进 `tail`，从而保证严格的无锁性（详尽交错追踪与代码见精学版）。

---

## 八、工程实践中的性能对比与课程总结（Slides 38–41）

### 8.1 无锁数据结构与锁的性能对比（Slide 38）

引用实证研究 *Hunt (2011), Characterizing the Performance and Energy Efficiency of Lock-Free Data Structures*：该研究以 `pthread_mutex` 全局锁的运行时间为基准，对比了无锁实现（`lf`）与细粒度锁实现（`fg`）在三类典型并发数据结构上的归一化运行时间：
- **队列（Queue）**
- **链表（Linked List）**
- **双端队列（Dequeue）**

实验表明，无锁结构并非在所有并发度与工作负载下都无条件快于细粒度锁：不同数据结构对争用模式、遍历写入开销及 CAS 重试次数的敏感度存在显著差异。

### 8.2 工程实践中：为何选择无锁数据结构？（Slide 39）

- 在本课程优化并行程序时，我们常假设**整台机器独占运行我们的程序**（这是科学计算、图形学、数据分析等高性能计算领域的典型假设）。
  - 在这种独占环境下，**编写良好的基于锁的代码往往可以与无锁代码一样快，甚至更快**。
- 然而，在许多真实系统场景中，基于锁的代码会遭遇严重的性能退化与可用性问题：
  - 在**多道程序（multi-programmed）**共享环境中，持有锁进入临界区的线程可能随时遭遇**缺页中断（page fault）**、**操作系统抢占（pre-emption）**或调度延迟。
  - 这会引发操作系统课程中经典的问题：**优先级反转（priority inversion）**、**锁护航效应（convoying）**，以及**线程在临界区内崩溃导致死锁**等。此时无锁数据结构的非阻塞进展保证便具有不可替代的系统价值。

### 8.3 本讲总结（Slide 40）

- **细粒度锁**用于降低锁争用、最大化共享数据结构操作的并行度；但过细的粒度会提高代码复杂度（增加缺陷风险）并抬升执行与存储开销。
- **无锁数据结构**提供了一种非阻塞方案，规避了互斥锁引发的阻塞与调度问题；但实现难度极高（在无锁设定下确保正确性与内存安全本身也会引入额外开销），并且在现代**弱内存一致性（relaxed consistency）**硬件上仍然必须正确插入**内存屏障（memory fences）**。
- **核心误区澄清**：**无锁设计并不能消除争用（contention）**。在高并发冲突下，Compare-and-Swap（CAS）依然会频繁失败，迫使线程不断自旋重试并引发缓存一致性流量风暴。

### 8.4 延伸阅读与课程项目建议（Slide 41）

- **Michael & Scott (1996)**：*Simple, Fast and Practical Non-Blocking and Blocking Concurrent Queue Algorithms*（多读者/多写者无锁队列）。
- **Harris (2001)**：*A Pragmatic Implementation of Non-Blocking Linked-Lists*（基于逻辑标记位的实用无锁链表）。
- **高质量技术文章**：
  - Dr. Dobb's：*Lock-Free Code: A False Sense of Security*（`http://www.drdobbs.com/cpp/lock-free-code-a-false-sense-of-security/210600279`）
  - MemSQL Blog：*Common Pitfalls in Writing Lock-Free Algorithms*（`http://developers.memsql.com/blog/common-pitfalls-in-writing-lock-free-algorithms/`）
- **关于课程项目的提醒**：学生经常倾向于选择实现无锁数据结构（如无锁链表、基于跳表的映射如 Java 的 `ConcurrentSkipListMap`、链表集合等）作为课程大作业——但通常而言，单纯复现经典无锁数据结构作为 15-418 期末项目在系统深度与工程探索空间上略显单薄。

![Slide 41：延伸阅读文献列表（Michael & Scott 1996、Harris 2001 与并发编程技术博客）及课程项目选题建议](/assets/images/17_lockfree_s41.png)
