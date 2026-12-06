本讲（CMU 15-418 / 15-618, Fall 2026, Lecture 17）系统讲授多核并发程序中的**细粒度同步**（Fine-grained Synchronization）、**细粒度锁**（Fine-grained Locking）与**无锁编程**（Lock-free Programming）。课程从传统互斥锁的粒度与开销问题切入，剖析硬件与语言级原子操作原语（CUDA 原子函数、GCC 内建函数、C++11 `std::atomic<T>` 与 x86 `LOCK` 前缀），以有序链表为例对比全局粗粒度锁与手递手（Hand-over-Hand）细粒度锁的并发机制与代价，进而系统展开非阻塞/无锁并发数据结构设计——包括单生产者单消费者有界与无界无锁队列、无锁栈及其 ABA 问题与双宽 CAS 解法、悬空内存访问与风险指针（Hazard Pointer）回收、无锁链表插入与删除的并发难题，最后结合实测性能数据探讨无锁数据结构的工程适用边界。

---

## 一、课程引入与原子操作原语（Slides 1–9）

### Slide 01 · 课程标题：细粒度同步与无锁编程

![Slide 01：课程标题——细粒度同步与无锁编程](/assets/slides/17_lockfree/slide-01.jpg)

- **课程名称**：并行计算机体系结构与编程（Parallel Computer Architecture and Programming）
- **课程编号与学期**：CMU 15-418 / 15-618, Fall 2026
- **第 17 讲主题**：细粒度同步与无锁编程（Lecture 17: Fine-grained synchronization & lock-free programming）

---

### Slide 02 · 今日主题

![Slide 02：今日主题](/assets/slides/17_lockfree/slide-02.jpg)

本讲涵盖以下三大核心主题：

- **细粒度同步**（Fine-grained Synchronization）
- **细粒度锁**（Fine-grained Locking）
- **无锁编程**（Lock-free Programming）

---

### Slide 03 · 锁带来的问题

![Slide 03：锁带来的问题与原子操作的寒武纪大爆发](/assets/slides/17_lockfree/slide-03.jpg)

- **锁可能体积庞大且开销昂贵**（Locks can be big and expensive）：
  - 实现或使用一把锁需要执行多少次原子操作？（How many atomic operations does one lock require?）
  - 多大规模的数据才值得配备一把独立的锁？（How much data requires one lock?）
- **原子操作的“寒武纪大爆发”**（“Cambrian explosion” of atomics）：
  - 处理器硬件直接提供丰富的复杂指令集（CISC）风格原子指令。
  - 编程语言层面也直接内置了对原子操作的支持。

---

### Slide 04 · CUDA 7 原子操作示例

![Slide 04：CUDA 7 原子操作示例](/assets/slides/17_lockfree/slide-04.jpg)

以 CUDA 7 为例，现代 GPU 提供了覆盖算术运算、数值交换、极值更新、循环计数、比较并交换以及按位逻辑运算的完整原子操作集合：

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
int          atomicAnd(int* address, int val); // 按位与（bitwise）
int          atomicOr(int* address, int val);  // 按位或（bitwise）
int          atomicXor(int* address, int val); // 按位异或（bitwise）
```

> 注：以上列表省略了额外的 64 位整型与 `unsigned int` 重载版本。

---

### Slide 05 · GCC 原子内建函数

![Slide 05：GCC 原子内建函数](/assets/slides/17_lockfree/slide-05.jpg)

GCC 编译器提供了两族 `__sync_*` 原子内建函数（Builtins），分别返回更新前的旧值（`fetch_and_op`）与更新后的新值（`op_and_fetch`）：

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

其中，`type` 可以为有符号或无符号的 `char`、`short`、`int` 或 `long`（`(unsigned) char, short, int, or long`）。

---

### Slide 06 · C++11 `atomic<T>`

![Slide 06：C++11 atomic<T> 原子模板](/assets/slides/17_lockfree/slide-06.jpg)

- **提供对整个对象的原子读、写以及读-改-写操作**（Provides atomic read, write, read-modify-write of entire objects）：
  - 其原子性既可能通过互斥锁（mutex）实现，也可能在 `T` 为基本数据类型时高效映射到处理器原生支持的原子指令。
- **为原子操作之前与之后的访存操作提供内存序语义**（Provides memory ordering semantics for operations before and after atomic operations）：
  - 默认采用**顺序一致性**（sequential consistency）。
  - 更多细节可查阅 `std::memory_order`。

```cpp
atomic<int> i;
i++; // 原子地递增 i

int a = i;
// 执行其他操作
i.compare_exchange_strong(a, 10); // 若 i 与 a 相等，则将 i 设为 10
bool b = i.is_lock_free();        // 若该原子类型的底层实现为无锁，则返回 true
```

- 当在 C++ 中实践本讲介绍的各类无锁编程思想时，`std::atomic<T>` 将是非常有用的基础工具。

---

### Slide 07 · 基于 `atomicCAS()` 实现原子 Fetch-and-Op

![Slide 07：基于 atomicCAS() 实现原子 fetch-and-op](/assets/slides/17_lockfree/slide-07.jpg)

首先回顾 `atomicCAS`（原子比较并交换，Compare-And-Swap）的语义——它在硬件层面原子地完成以下逻辑：

```cpp
// atomicCAS:
// 原子比较并交换会以原子方式执行如下逻辑
int atomicCAS(int* addr, int compare, int val) {
    int old = *addr;
    *addr = (old == compare) ? val : old;
    return old;
}
```

- **课堂练习**：如何仅用 `atomicCAS()` 构造出任意的原子 `fetch+op` 操作？
  - 尝试实现：`atomic_max()`

```cpp
void atomic_max(int* addr, int x) {
    int old = *addr;
    int new = max(old, x);
    while (atomicCAS(addr, old, new) != old) {
        old = *addr;
        new = max(old, x);
    }
}
```

> 注释：原幻灯片代码中使用了变量名 `new` 演示逻辑；在标准 C++ 编译时应改名为 `new_val` 等非关键字标识符。

- **进一步思考**：下面两个操作又该如何基于 `atomicCAS()` 实现？

```cpp
int  atomic_increment(int* addr, int x); // 适用于带符号整数 x
void lock(int* addr);
```

> **解析提示**：
> - `atomic_increment` 可套用与 `atomic_max` 完全相同的 CAS 重试循环，将新值计算改为 `old + x`，并在循环退出后返回 `old`（或 `old + x`）。
> - `lock(int* addr)` 可写成自旋等待循环 `while (atomicCAS(addr, 0, 1) != 0) {}`，当锁状态从 `0`（空闲）成功原子切换为 `1`（占用）时获取锁。

---

### Slide 08 · 硬件如何保证操作的原子性？

![Slide 08：x86 LOCK 前缀实现硬件原子性的机制](/assets/slides/17_lockfree/slide-08.jpg)

- **x86 的 `LOCK` 指令前缀**（x86 Lock prefix）：
  - **若目标内存地址已缓存在本核缓存中**：缓存在整个原子操作完成前会一直保留该缓存行（不让出其独占权，即缓存锁机制）。
  - **若未缓存（或无法使用缓存锁）**：
    - 在基于总线的互连架构中，处理器会拉起 `LOCK` 信号并在操作完成前独占总线（总线锁）。
    - 在其他非总线设计（如点对点/目录式互连）中，处理器通常会在原子操作完成前对其他核心发来的该缓存行请求回复拒绝应答（NACK），迫使对方重试。

> **特别注意**（N.B.）：各原子操作必须作用于**互不重叠的内存地址**（Operations must be made on non-overlapping addresses）。

---

### Slide 09 · “无锁”过渡：不用锁的原子操作

![Slide 09：“无锁”概念过渡页](/assets/slides/17_lockfree/slide-09.jpg)

- 前述各节的示例均在**不使用锁**（without *locks*）的情况下实现了对单个内存位置的原子更新。

---

## 二、共享数据结构并发问题与细粒度锁（Slides 10–23）

### Slide 10 · 对多个内存位置实施“原子化”

![Slide 10：如何对跨越多个内存位置的数据结构实施原子保护](/assets/slides/17_lockfree/slide-10.jpg)

- 实际的数据结构往往跨越多个内存位置，远大于单个字长（Data structures are often larger than a single memory location）：
  - **核心问题**：如何对整个数据结构提供安全的并发保护？（How can an entire data structure be protected?）

---

### Slide 11 · 示例：有序链表

![Slide 11：有序链表的串行实现代码](/assets/slides/17_lockfree/slide-11.jpg)

**思考问题**：如果多个线程同时操作下面的有序链表，会发生什么错误？（What can go wrong if multiple threads operate on the linked list simultaneously?）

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

    // 为保持幻灯片简洁，假设在表头之前插入的边界情况已在此处处理
    Node* prev = list->head;
    Node* cur  = list->head->next;

    while (cur) {
        if (cur->value > value)
            break;

        prev = cur;
        cur  = cur->next;
    }
    n->next    = cur;
    prev->next = n;
}

void delete(List* list, int value) {
    // 为保持幻灯片简洁，假设删除首元素的边界情况已在此处处理
    Node* prev = list->head;
    Node* cur  = list->head->next;

    while (cur) {
        if (cur->value == value) {
            prev->next = cur->next;
            delete cur;
            return;
        }

        prev = cur;
        cur  = cur->next;
    }
}
```

---

### Slide 12 · 并发插入示例（步骤一：线程 1 准备插入 6）

![Slide 12：并发插入示例——线程 1 定位前驱与后继节点](/assets/slides/17_lockfree/slide-12.jpg)

考虑如下并发场景：
- **线程 1**（Thread 1）尝试插入 `6`
- **线程 2**（Thread 2）尝试插入 `7`

**图示解读**：
- 上方为初始有序链表：`3 -> 5 -> 10 -> 11 -> 18 -> NULL`（末尾黑色方块代表空指针 `NULL`）。
- 下方展示线程 1 的遍历结果：线程 1 找到了满足 `5 <= 6 < 10` 的位置，令 `prev` 指向节点 `5`、`cur` 指向节点 `10`，准备将新节点 `6`（橙色框）以红色箭头所示方式接入 `5` 与 `10` 之间（`6->next = 10`，`5->next = 6`）。

---

### Slide 13 · 并发插入示例（步骤二：线程 2 同时插入 7 导致插入丢失）

![Slide 13：并发插入示例——竞争条件导致节点 6 丢失](/assets/slides/17_lockfree/slide-13.jpg)

继续追踪上述并发插入场景（线程 1 插入 `6`，线程 2 插入 `7`）：

- **图示上半部分**：
  - 线程 1 遍历定位到 `prev = 5`、`cur = 10`，准备将节点 `6` 链接到 `5` 与 `10` 之间。
  - 线程 2 在线程 1 完成修改之前同步遍历，同样定位到完全相同的 `prev = 5`、`cur = 10`，准备将节点 `7` 链接到 `5` 与 `10` 之间。
- **关键结论**：线程 1 与线程 2 计算出了完全相同的 `prev` 与 `cur`，结果导致其中一次插入被完全丢失！（Thread 1 and thread 2 both compute same `prev` and `cur`. Result: one of the insertions gets lost!）
- **图示下半部分（最终结果）**：假设线程 1 先于线程 2 更新 `prev->next`，随后线程 2 用 `prev->next = 7` 覆盖了节点 `5` 的后继指针。最终链表变为 `3 -> 5 -> 7 -> 10 -> 11 -> 18 -> NULL`，线程 1 插入的节点 `6` 从链表中断链并彻底丢失（同时造成内存泄漏）。

---

### Slide 14 · 方案 1：用单把全局锁保护整个链表

![Slide 14：方案 1——使用单把全局链表锁](/assets/slides/17_lockfree/slide-14.jpg)

最直接的同步方案是在 `List` 结构体中增加一把**每链表独占的全局锁**（Per-list lock），将 `insert` 与 `delete` 的链表遍历与修改操作包入临界区：

```cpp
struct Node {
    int value;
    Node* next;
};

struct List {
    Node* head;
    Lock  lock;   // <--- 每链表一把全局锁（Per-list lock）
};

void insert(List* list, int value) {
    Node* n = new Node;
    n->value = value;

    lock(list->lock);

    // 为保持幻灯片简洁，假设在表头之前插入的边界情况已在此处处理
    Node* prev = list->head;
    Node* cur  = list->head->next;

    while (cur) {
        if (cur->value > value)
            break;

        prev = cur;
        cur  = cur->next;
    }
    n->next    = cur;
    prev->next = n;
    unlock(list->lock);
}

void delete(List* list, int value) {
    lock(list->lock);

    // 为保持幻灯片简洁，假设删除首元素的边界情况已在此处处理
    Node* prev = list->head;
    Node* cur  = list->head->next;

    while (cur) {
        if (cur->value == value) {
            prev->next = cur->next;
            delete cur;
            unlock(list->lock);
            return;
        }

        prev = cur;
        cur  = cur->next;
    }
    unlock(list->lock);
}
```

> 细节提示：在 `insert()` 中，新节点内存分配（`new Node`）与赋值被放在 `lock(list->lock)` 之前执行以尽量缩短临界区；而在 `delete()` 中，提前返回路径与循环结束路径均须调用 `unlock(list->lock)` 以避免锁泄漏。

---

### Slide 15 · 单把全局锁的优缺点分析

![Slide 15：单把全局锁的优点与局限](/assets/slides/17_lockfree/slide-15.jpg)

- **优点**（Good）：
  - 相对容易为数据结构操作实现正确的互斥访问（我们刚刚就轻松完成了！）。
- **缺点**（Bad）：
  - 对该数据结构的所有操作都被迫完全串行化（serialized）。
  - **可能**（*May*，幻灯片特意加下划线强调）会限制并行应用程序的整体性能——当数据结构访问成为程序热点时，粗粒度锁会成为严重瓶颈。

---

### Slide 16 · 挑战：谁能做得更好？

![Slide 16：开放挑战——能否设计出支持更高并发度的链表同步方案？](/assets/slides/17_lockfree/slide-16.jpg)

幻灯片重新展示未加锁的有序链表代码及链表示意图 `3 -> 5 -> 10 -> 11 -> 18 -> NULL`，向课堂抛出设计挑战：**谁能打破全局锁的串行化限制，让作用在链表不同区段的操作得以并行推进？**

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

    // 为保持幻灯片简洁，假设在表头之前插入的边界情况已在此处处理
    Node* prev = list->head;
    Node* cur  = list->head->next;

    while (cur) {
        if (cur->value > value)
            break;

        prev = cur;
        cur  = cur->next;
    }

    prev->next = n;
    n->next    = cur;
}

void delete(List* list, int value) {
    // 为保持幻灯片简洁，假设删除首元素的边界情况已在此处处理
    Node* prev = list->head;
    Node* cur  = list->head->next;

    while (cur) {
        if (cur->value == value) {
            prev->next = cur->next;
            delete cur;
            return;
        }

        prev = cur;
        cur  = cur->next;
    }
}
```

> 注释：原幻灯片此处 `insert()` 末尾两行写作 `prev->next = n; n->next = cur;`（在无锁并发读视角下存在瞬时断链顺序问题，Slide 11、14、21 均采用更规范的先设 `n->next = cur` 再设 `prev->next = n`）。

---

### Slide 17 · 方案 2：“手递手”加锁示意（步骤一：T0 遍历至待删节点 11）

![Slide 17：手递手加锁动画步骤一——T0 沿链表步进加锁至节点 10 与 11](/assets/slides/17_lockfree/slide-17.jpg)

引入**方案 2：“手递手”加锁**（“hand-over-hand” locking，又称锁耦合 Lock Coupling）：为链表中的每个节点配置独立锁，线程在沿链表前进时，先获取下一节点的锁，再释放上一节点的锁，始终像攀爬横梯一样“抓住新梯级再松开旧梯级”。

**图示解读**：
- 当前执行操作：`Thread 0: delete(11)`。
- 图中展示了 `T0` 从表头 `3` 经由 `5` 逐步推进至 `10` 与 `11` 的路径（静态导出图叠加显示了 `T0` 经过的红色锁定标记，其中下方标注 `T0 prev` 位于节点 `10`、`T0 cur` 位于节点 `11`）。
- 当 `T0` 抵达目标位置时，它仅需持有 `T0 prev`（节点 `10`）与 `T0 cur`（节点 `11`）的锁，前方的节点 `3` 与 `5` 的锁在步进过程中已经释放。

---

### Slide 18 · 方案 2：“手递手”加锁示意（步骤二：T1 并发追随执行 `delete(10)`）

![Slide 18：手递手加锁动画步骤二——T0 持有 10 与 11 的同时 T1 并发进入 3 与 5](/assets/slides/17_lockfree/slide-18.jpg)

**图示解读**：
- 并发操作：
  - `Thread 0: delete(11)`
  - `Thread 1: delete(10)`
- 在 `T0` 仍持有节点 `10`（`T0 prev`）和节点 `11`（`T0 cur`）的红色锁并准备删除 `11` 的同时，`T1` 已能够并发进入链表前半段，依次对节点 `3` 和 `5` 加锁（橙色 `T1` 标记）。
- 随后 `T1` 在尝试获取节点 `10` 的锁时会短暂等待 `T0` 释放，不会破坏 `T0` 正在进行的指针修改；两者实现了沿链表的流水线式并行遍历。

---

### Slide 19 · 方案 2：“手递手”加锁示意（步骤三：T0 删除 11 后 T1 获得节点 10 的锁）

![Slide 19：手递手加锁动画步骤三——T0 完成删除 11，T1 持有节点 5 与 10 的锁](/assets/slides/17_lockfree/slide-19.jpg)

**图示解读**：
- 并发操作：`Thread 0: delete(11)` 与 `Thread 1: delete(10)`。
- `T0` 已将节点 `10` 的 `next` 指针直接改指向节点 `18`，释放了节点 `10` 与 `11` 的锁，并安全销毁节点 `11`。
- 紧接着，`T1` 释放了节点 `3` 的锁，成功获取到节点 `10` 的锁。此时 `T1` 同时持有节点 `5`（`prev`）和节点 `10`（`cur`）的橙色锁，且链表结构已一致地更新为 `3 -> 5 -> 10 -> 18 -> NULL`。

---

### Slide 20 · 方案 2：“手递手”加锁示意（步骤四：T1 完成删除 10）

![Slide 20：手递手加锁动画步骤四——T1 完成删除 10，链表更新为 3 -> 5 -> 18](/assets/slides/17_lockfree/slide-20.jpg)

**图示解读**：
- 并发操作：`Thread 0: delete(11)` 与 `Thread 1: delete(10)`。
- `T1` 将节点 `5` 的 `next` 指针更新为指向节点 `18`，摘除并释放节点 `10`，随后释放节点 `5` 的橙色锁。
- 最终链表完整、无损地收敛为 `3 -> 5 -> 18 -> NULL`，两次并发删除均安全完成。

---

### Slide 21 · 方案 2：细粒度锁的代码实现与进阶思考

![Slide 21：方案 2——手递手细粒度锁完整代码实现](/assets/slides/17_lockfree/slide-21.jpg)

为每个节点及链表头指针分别配备一把锁，即可写出如下手递手细粒度锁实现（幻灯片中以红色标出新增的锁字段及加锁/解锁语句）：

```cpp
struct Node {
    int   value;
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

    // 为保持幻灯片简洁，假设在表头之前插入的边界情况已在此处处理
    Node *prev, *cur;

    lock(list->lock);
    prev = list->head;
    cur  = list->head->next;

    lock(prev->lock);
    unlock(list->lock);
    if (cur) lock(cur->lock);

    while (cur) {
        if (cur->value > value)
            break;

        Node* old_prev = prev;
        prev = cur;
        cur  = cur->next;
        unlock(old_prev->lock);
        if (cur) lock(cur->lock);
    }

    n->next    = cur;
    prev->next = n;

    unlock(prev->lock);
    if (cur) unlock(cur->lock);
}

void delete(List* list, int value) {
    // 为保持幻灯片简洁，假设删除表头元素的边界情况已在此处处理
    Node *prev, *cur;

    lock(list->lock);
    prev = list->head;
    cur  = list->head->next;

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
        cur  = cur->next;
        unlock(old_prev->lock);
        if (cur) lock(cur->lock);
    }
    unlock(prev->lock);
}
```

- **留给学生的挑战题**（Challenge to students）：上述 `insert()` 的实现还有办法进一步改进，是什么？（there is a way to further improve the implementation of `insert()`. What is it?）

> **深度解析**：
> 1. **省去最终节点锁（或延迟对 `cur` 加锁）**：在 `insert()` 中，只要线程持有 `prev->lock`，任何其他线程都无法删除 `cur`（因为删除 `cur` 必须先持有 `prev->lock`），也无法在 `prev` 之后插入新节点，且 `cur->value` 是不可变字段。因此判断 `cur->value > value` 以及在 `prev` 后插入 `n` 时，实际上**无需持有 `cur->lock`**——仅当需要继续向后推进（使 `cur` 成为新的 `prev`）时才获取 `cur->lock`，从而在目标插入点避免一次无谓的加锁/解锁与潜在竞争。
> 2. **工程边界提示**：原代码开头在持有 `list->lock` 时读出 `cur = list->head->next`，却在获取 `prev->lock` 之前读取了 `prev->next`；严谨实现应在获得 `prev->lock` 之后再读取 `cur = prev->next`，以避免释放 `list->lock` 后其他线程修改 `prev->next` 造成竞态。

---

### Slide 22 · 细粒度锁的目标、挑战与代价

![Slide 22：细粒度锁的目标、正确性挑战与性能代价](/assets/slides/17_lockfree/slide-22.jpg)

- **目标**：在数据结构操作内部挖掘并行度（Goal: enable parallelism in data structure operations）
  - 降低对全局数据结构锁的竞争（contention）。
  - 在前述链表例子中，单把全局大锁（monolithic lock）过于保守——作用于链表不同区段的操作完全可以并行推进。
- **挑战**：确保正确性非常棘手（Challenge: tricky to ensure correctness）
  - 准确判断何时必须保持互斥访问。
  - **死锁问题**（Deadlock?）：你如何一眼判断前面的手递手链表代码绝对不会发生死锁？（答案：所有线程均严格按照从表头到表尾的**单一全局锁序**获取节点锁，不可能形成循环等待环路。）
  - **活锁问题**（Livelock?）：若采用“尝试加锁失败则回退重试”的策略，则还需警惕线程反复让步导致整体无法前进。
- **代价**（Costs?）：
  - **遍历步进加锁开销**：每前进一步都要获取和释放一次锁，不仅增加了大量额外指令，更关键的是**原本只读的链表遍历现在变成了频繁的内存写操作**（获取/释放锁会修改锁变量并引发跨核缓存行失效与总线流量）。
  - **额外存储开销**：每个节点都需要配备一把独立的锁（a lock per node）。
  - **思考问题**：是否存在一种折中方案，以牺牲少量并行度换取显著降低的开销？（提示：这与任务粒度的选择本质上是同一类权衡问题——例如将链表每 $K$ 个节点划为一段共享一把锁，或使用分段锁/锁条带化 Lock Striping，以及针对读多写少场景采用读写锁或乐观验证锁。）

---

### Slide 23 · 课后练习：细粒度锁二叉搜索树

![Slide 23：课后练习——实现支持细粒度锁的二叉搜索树](/assets/slides/17_lockfree/slide-23.jpg)

- **练习题目**：实现一个采用细粒度锁、支持并发 `insert` 与 `delete` 操作的二叉搜索树（Binary Search Tree）。

```cpp
struct Tree {
    Node* root;
};

struct Node {
    int   value;
    Node* left;
    Node* right;
};

void insert(Tree* tree, int value);
void delete(Tree* tree, int value);
```

> **思路提示**：`insert` 可沿树根向下采用手递手加锁；`delete` 当目标节点同时拥有左右子树时（需用中序后继/前驱替换），必须严格维持自顶向下的加锁顺序（如持续持有待删节点锁，同时沿其右子树向左下以手递手方式定位最小节点），从而彻底杜绝死锁。

---

## 三、无锁数据结构与 SPSC 无锁队列（Slides 24–29）

### Slide 24 · 章节过渡：无锁数据结构

![Slide 24：章节过渡页——无锁数据结构](/assets/slides/17_lockfree/slide-24.jpg)

本讲自此进入第二大核心主题：**无锁数据结构**（Lock-free data structures）。

---

### Slide 25 · 阻塞算法与阻塞数据结构

![Slide 25：阻塞算法与阻塞数据结构的定义与示例](/assets/slides/17_lockfree/slide-25.jpg)

- **阻塞算法定义**：如果一个算法允许单个线程无限期地阻止其他线程完成对共享数据结构的操作，则称其为**阻塞算法**（A blocking algorithm allows one thread to prevent other threads from completing operations on a shared data structure indefinitely）。
- **典型示例**：
  - 线程 0 获取了链表中某个节点的锁。
  - 线程 0 被操作系统换出（swapped out / 抢占），或者发生崩溃（crashes），或者执行极其缓慢（例如触发了缺页异常 page fault）等。
  - 此时，尽管线程 0 并没有在积极推进对数据结构的修改，但其他所有依赖该锁的线程都无法完成操作。
- **本质判定原则**：任何使用锁的算法**都是阻塞的**，无论该锁的底层**实现方式**（*implementation*，幻灯片加下划线强调）采用的是自旋等待（spinning）还是阻塞抢占（pre-emption）。

---

### Slide 26 · 无锁算法的定义与系统级进展保证

![Slide 26：无锁算法的严格定义与系统级进展保证](/assets/slides/17_lockfree/slide-26.jpg)

- **无锁（Lock-free）定义**：如果一个非阻塞算法保证在任意时刻至少有**某个**（*some*，幻灯片加下划线强调）线程能够取得进展，即满足**系统级进展**（“systemwide progress”），则称该算法是**无锁的**（lock-free）。
  - 在无锁算法中，即使操作系统在最不巧的时机抢占（preempt）了某个线程，也不可能阻碍系统其余部分继续向前推进。
  - **注意**：这一定义**并不排除单个特定线程发生饥饿**（starvation）的可能（若要求每个线程都在有限步内必然完成，则属于更强的**无等待** Wait-free 性质）。

---

### Slide 27 · 单读者单写者有界无锁队列

![Slide 27：单读者单写者有界无锁队列实现](/assets/slides/17_lockfree/slide-27.jpg)

首先考察最简洁的无锁并发数据结构——**单读者、单写者有界队列**（Single reader, single writer **bounded** queue *）：

```cpp
struct Queue {
    int data[N];
    int head; // 队列头部（下一个待读取元素）
    int tail; // 下一个空闲槽位
};

void init(Queue* q) {
    q->head = q->tail = 0;
}

// 若队列已满则返回 false
bool push(Queue* q, int value) {
    // 当 tail 位于 head 的前一个槽位时判定队满
    if (q->tail == MOD_N(q->head - 1))
        return false;

    q.data[q->tail] = value;
    q->tail = MOD_N(q->tail + 1);
    return true;
}

// 若队列为空则返回 false
bool pop(Queue* q, int* value) {
    // 若非空
    if (q->head != q->tail) {
        *value = q->data[q->head];
        q->head = MOD_N(q->head + 1);
        return true;
    }
    return false;
}
```

- **核心特性**：
  - 同一时刻仅有**两个线程**（一个生产者、一个消费者）访问队列，其中生产者独占写入 `tail`、消费者独占写入 `head`。
  - 两个线程之间从不显式同步或相互等待：
    - 队列为空时，`pop` 直接返回失败（`false`）；队列已满时，`push` 直接返回失败（`false`）。

> **脚注 `*`**：此处暂且假设底层为**顺序一致**（sequentially consistent）的存储系统（或者已插入恰当的内存屏障 memory fences，或使用 C++11 `atomic<>`）。
>
> **代码勘误注**：原幻灯片第 18 行将 `q->data[q->tail]` 误印为 `q.data[q->tail]`；此外循环缓冲区空出 1 个槽位区分队空与队满，故实际最大容量为 $N - 1$。

---

### Slide 28 · 单读者单写者无界无锁队列

![Slide 28：单读者单写者无界无锁队列实现](/assets/slides/17_lockfree/slide-28.jpg)

进一步将有界环形数组扩展为基于链表的**单读者、单写者无界队列**（Single reader, single writer **unbounded** queue *，来源：*Dr. Dobb's Journal*）：

```cpp
struct Node {
    Node* next;
    int   value;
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
    n->next  = NULL;
    n->value = value;

    q->tail->next = n;
    q->tail = q->tail->next;

    // 延迟回收已被消费者出队的历史节点
    while (q->reclaim != q->head) {
        Node* tmp = q->reclaim;
        q->reclaim = q->reclaim->next;
        delete tmp;
    }
}

// 若队列为空则返回 false
bool pop(Queue* q, int* value) {
    if (q->head != q->tail) {
        *value  = q->head->next->value;
        q->head = q->head->next;
        return true;
    }
    return false;
}
```

- **设计要点**：
  - `tail` 指向**最新加入的最后一个元素**（Tail points to last element added）。
  - `head` 指向**队首有效元素之前的哨兵节点**（Head points to element BEFORE head of queue），因此 `pop()` 读取的是 `q->head->next->value`（幻灯片中以红色标出 `->next`）。
  - **内存分配与节点释放均由同一线程（生产者）完成**（Allocation and deletion performed by the same thread (producer)）：消费者仅推进 `head` 指针而不执行 `delete`，生产者则借助 `reclaim` 指针在每次 `push` 时安全清理 `[reclaim, head)` 区间内的已消费节点（幻灯片中以红色标出回收循环）。

> **脚注 `*`**：此处暂且假设底层为顺序一致的存储系统（或具备恰当的内存屏障 / C++11 `atomic<>`）。

---

### Slide 29 · 单读者单写者无界无锁队列的执行演进图示

![Slide 29：单读者单写者无界无锁队列指针演进与回收过程](/assets/slides/17_lockfree/slide-29.jpg)

本页通过 6 个连续状态快照，完整演示 `head`、`tail` 与 `reclaim` 三个指针的协同演化：

1. **初始状态（`init` 之后）**：链表仅包含一个空哨兵节点，指向 `NULL`（黑色方块），`head`、`tail`、`reclaim` 三者全部指向该哨兵节点。
2. **执行 `push 3, push 10`**：链表变为 `[哨兵] -> [3] -> [10] -> NULL`。`head` 与 `reclaim` 仍停留在哨兵节点，`tail` 前移指向 `10`。
3. **执行 `pop`（返回 `3`）**：消费者读取 `head->next`（即 `3`）并将 `head` 前移至节点 `3`。此时 `reclaim` 仍在哨兵节点，`head` 指向 `3`，`tail` 指向 `10`（哨兵节点尚未释放）。
4. **执行 `pop`（返回 `10`）**：消费者读取 `head->next`（即 `10`）并将 `head` 前移至节点 `10`。此时 `tail` 与 `head` 重合于节点 `10`（节点 `10` 成为新的逻辑哨兵），`reclaim` 仍指向最初的哨兵节点。
5. **执行 `pop`（返回 `false`，队列为空）**：由于 `head == tail`，队列判定为空，直接返回 `false`，三个指针均保持不变。
6. **执行 `push 5`（触发回收 triggers reclaim）**：生产者先在 `10` 后挂接新节点 `5` 并将 `tail` 移至 `5`；随后进入 `while (q->reclaim != q->head)` 循环，依次释放最初的哨兵节点与节点 `3`，直至 `reclaim` 追上 `head` 停在节点 `10`。最终状态为 `[10] (reclaim, head) -> [5] (tail) -> NULL`。

---

## 四、无锁栈、ABA 问题与安全内存回收（Slides 30–35）

### Slide 30 · 无锁栈（初次尝试）

![Slide 30：基于 CAS 的多生产者多消费者无锁栈（初次尝试）](/assets/slides/17_lockfree/slide-30.jpg)

当并发线程数扩展至多生产者、多消费者（MPMC）时，单靠普通读写已不足以保证安全，需要借助硬件 `compare_and_swap`（CAS）实现**无锁栈**（Treiber Stack 雏形）：

```cpp
struct Node {
    Node* next;
    int   value;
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

- **核心思想**（Main idea）：只要在操作期间没有其他线程修改栈顶，当前线程的修改就能通过 CAS 原子提交并顺利完成；若检测到并发修改，则读取最新栈顶重试。
- **与前述细粒度锁方案的本质区别**：在之前的细粒度锁链表中，实现方式是**对数据结构的局部区域加锁**以支持细粒度并发访问；而在这里，线程**根本不持有数据结构上的任何锁**。

> **脚注 `*`**：此处暂且假设底层为顺序一致的存储系统（或具备恰当的内存屏障 / C++11 `atomic<>`）。

---

### Slide 31 · ABA 问题详解

![Slide 31：无锁栈中的 ABA 问题时序图](/assets/slides/17_lockfree/slide-31.jpg)

上述“初次尝试”的无锁栈隐藏着经典的 **ABA 问题**（The ABA problem）。图中 `A`、`B`、`C`、`D` 均代表**栈节点的内存地址**（`A, B, C, and D are stack node addresses.`），左侧竖直时间轴自上而下推进：

1. **初始栈结构**：`top -> A -> B -> C -> NULL`。
2. **线程 0 开始出栈**：线程 0 调用 `begin pop()`，读入局部变量 `old_top = A`、`new_top = B`，随后在执行 CAS 之前被调度暂停（图中左侧竖直虚线箭头表示线程 0 处于挂起等待状态）。
3. **线程 1 弹出 `A`**：线程 1 调用 `begin pop()`（读到 `old_top == A`）并迅速完成 `complete pop()`，返回节点 `A`。此时栈变为 `top -> B -> C -> NULL`。
4. **线程 1 压入 `D`**：线程 1 执行 `begin push(D)` 并完成 `complete push(D)`。此时栈变为 `top -> D -> B -> C -> NULL`。
5. **线程 1 复用并重新压入 `A`**：线程 1 修改了节点 `A` 的内容（例如设 `value = 42`），然后再次调用 `begin push(A)` 并完成 `complete push(A)`。此时栈变为 `top -> A -> D -> B -> C -> NULL`。
6. **线程 0 恢复执行并酿成灾难**：线程 0 执行 `compare_and_swap(&s->top, A, B)`。由于当前栈顶指针地址恰好又是 `A`，**CAS 误判栈未被修改而成功执行，强行将 `top` 设为了 `B`！** 线程 0 完成 `pop()` 返回 `A`，栈变为 `top -> B -> C -> NULL`。
7. **严重后果**（红色警示）：**栈结构遭到破坏，节点 `D` 被永久丢失！**（Stack structure is corrupted! (lost D)）

---

### Slide 32 · 使用计数器解决 ABA 问题的无锁栈

![Slide 32：利用出栈计数器与双比较交换（DCAS）解决 ABA 问题](/assets/slides/17_lockfree/slide-32.jpg)

为了打破“地址相同即状态未变”的错觉，在 `Stack` 结构体中增加一个单调递增的出栈版本号计数器 `pop_count`（幻灯片中以红色标出新增字段及双比较交换调用）：

```cpp
struct Node {
    Node* next;
    int   value;
};

struct Stack {
    Node* top;
    int   pop_count;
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
        int   pop_count = s->pop_count;
        Node* top       = s->top;
        if (top == NULL)
            return NULL;
        Node* new_top = top->next;
        // 原子检验 top 与 pop_count 两者是否均未发生变化（本例中未变则返回 true）
        if (double_compare_and_swap(&s->top,       top,       new_top,
                                    &s->pop_count, pop_count, pop_count + 1))
            return top;
    }
}
```

- **机制说明**：
  - 维护一个记录 `pop` 操作次数的计数器 `pop_count`（红色箭头标注：`double_compare_and_swap` 同时检测 `s->top` 与 `s->pop_count` 两者是否均未改变，若均未改变则原子更新并返回 `true`）。即便地址 `A` 被弹出后又重新压回，`pop_count` 也已递增，线程 0 的 CAS 必将失败并重试。
  - 该实现需要底层硬件支持**双地址比较交换**（DCAS，Double Compare-And-Swap）或**双字宽比较交换**（doubleword CAS）。
  - 除版本号计数器外，也可以通过受控的节点内存分配与元素复用策略来规避 ABA 问题（例如延迟重用已弹出节点的地址）。

---

### Slide 33 · x86 平台上的宽比较交换指令

![Slide 33：x86 架构的宽比较交换指令 cmpxchg8b 与 cmpxchg16b](/assets/slides/17_lockfree/slide-33.jpg)

- **x86 支持“宽”比较并交换指令**（“wide” compare-and-swap instruction）：
  - 它并非严格意义上可操作两个任意独立内存地址的 DCAS（即上一页伪代码所用的通用双地址 `double_compare_and_swap`）。
  - 但我们只需保证栈结构中的 `count` 与 `top` 两个字段在内存中**相邻连续存放**，即可直接利用下面的单条宽字比较交换指令同时原子更新两者。
- **`cmpxchg8b`**：
  - 意为“比较并交换 8 字节”（compare and exchange eight bytes）。
  - 可用于对两个相邻的 32 位值执行原子比较交换。
- **`cmpxchg16b`**：
  - 意为“比较并交换 16 字节”（compare and exchange 16 bytes）。
  - 可用于对两个相邻的 64 位值（如 64 位指针 + 64 位计数器）执行原子比较交换。

---

### Slide 34 · 另一个难题：引用已释放的内存

![Slide 34：无锁栈中的悬空指针问题——访问已被其他线程释放的节点内存](/assets/slides/17_lockfree/slide-34.jpg)

在前面的无锁栈中，`pop()` 直接返回 `Node*` 指针而未释放内存。如果我们将接口改为按值入栈/出栈，并在 `push` 中分配 `new Node`、在 `pop` 中执行 `delete` 回收节点，就会立刻暴露出无锁编程的**第二大经典难题——引用已释放的内存**（referencing freed memory，即 Use-After-Free）：

```cpp
struct Node {
    Node* next;
    int   value;
};

struct Stack {
    Node* top;
    int   pop_count;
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
        old.top       = s->top;

        if (old.top == NULL)
            return NULL;

        Stack new_stack;
        new_stack.top       = old.top->next; // <--- 危险点！
        new_stack.pop_count = old.pop_count + 1;

        if (doubleword_compare_and_swap(&s, &old, new_stack)) {
            int value = top->value;
            delete top;
            return value;
        }
    }
}
```

- **红色圆圈与箭头标注解析**：幻灯片用红圈重点圈出了 `old.top->next;`，并指出：**执行到此处时，`top`（即 `old.top`）可能已经被另一个成功将其弹出的线程调用 `delete` 释放掉了！**（`top might have been freed at this point by the thread that popped it.`）一旦当前线程解引用已归还操作系统的内存页，就可能触发段错误（Segmentation Fault）或读入垃圾数据。

> 代码注：原幻灯片在 `if` 分支内简写成了 `top->value` 与 `delete top`（对应局部变量 `old.top`），且 `doubleword_compare_and_swap` 第一个参数原图印为 `&s`（实际应为 `s`）。

---

### Slide 35 · 风险指针（Hazard Pointer）与延迟回收

![Slide 35：风险指针（Hazard Pointer）安全内存回收机制](/assets/slides/17_lockfree/slide-35.jpg)

**核心策略——风险指针**（Hazard pointer）：在确认所有其他线程都不再持有某节点的引用之前，避免释放该节点（avoid freeing nodes until it's determined all other threads do not hold reference to node）。

```cpp
struct Node {
    Node* next;
    int   value;
};

struct Stack {
    Node* top;
    int   pop_count;
};

// 每线程私有（但对其他线程只读可见）的指针：
// 记录当前线程正在访问、因此绝不能被删除的节点
Node* hazard;

// 每线程私有的待回收节点链表
Node* retireList;
int   retireListSize;

// 尽可能安全地删除待回收节点
void retire(Node* ptr) {
    push(retireList, ptr);
    retireListSize++;

    if (retireListSize > THRESHOLD)
        for (each node n in retireList) {
            if (n not pointed to by any
                thread's hazard pointer) {
                remove n from list
                delete n;
            }
        }
}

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
        old.top       = s->top;

        if (old.top == NULL) return NULL;

        hazard = old.top;
        Stack new_stack;
        new_stack.top       = old.top->next;
        new_stack.pop_count = old.pop_count + 1;

        if (doubleword_compare_and_swap(&s, &old, new_stack)) {
            int value = old.top->value;
            retire(old.top);
            return value;
        }
        hazard = NULL;
    }
}
```

- **工作流程**：
  1. 线程在解引用 `old.top->next` 之前，先将目标节点地址发布到本线程的 `hazard` 风险指针中，向全局宣告“我正准备访问此节点，请勿回收”。
  2. 成功弹出节点后，不直接调用 `delete`，而是调用 `retire(old.top)` 将该节点挂入本线程的待回收列表 `retireList`。
  3. 当 `retireListSize` 超过设定阈值 `THRESHOLD` 时，批量扫描所有线程的 `hazard` 指针集合：凡是未被任何线程的风险指针引用的节点，即可安全地从列表中移除并执行 `delete`。

> **工程严谨性提示**：本页代码为便于课堂理解进行了简化。在生产级 Hazard Pointer 实现中：（1）写入 `hazard = old.top` 并插入全内存屏障后，必须**重新验证** `s->top == old.top`（防止在读取 `old.top` 与写入 `hazard` 之间的空窗期内节点已被释放）；（2）在 `pop()` 成功返回前也应清空 `hazard = NULL`，以免无限期阻碍该节点的后续回收。

---

## 五、无锁链表、实测性能对比与工程总结（Slides 36–41）

### Slide 36 · 无锁链表插入操作

![Slide 36：仅支持插入操作的无锁链表实现](/assets/slides/17_lockfree/slide-36.jpg)

如果链表**仅支持插入操作**（无并发删除），则可以利用单条 CAS 简洁地实现无锁插入：

```cpp
struct Node {
    int   value;
    Node* next;
};

struct List {
    Node* head;
};

// 在指定节点 after 之后插入新节点
void insert_after(List* list, Node* after, int value) {
    Node* n = new Node;
    n->value = value;

    // 为便于课堂讨论保持幻灯片代码简洁，假设向空链表插入的情况已在此处处理
    Node* prev = list->head;

    while (prev->next) {
        if (prev == after) {
            while (1) {
                Node* old_next = prev->next;
                n->next = old_next; // 幻灯片红字强调：先将新节点接好后继，再原子切换 prev->next
                if (compare_and_swap(&prev->next, old_next, n) == old_next)
                    return;
            }
        }
        prev = prev->next;
    }
}
```

- **与细粒度锁实现相比的优势**（幻灯片右侧总结）：
  - **无加锁开销**（No overhead of taking locks）——遍历过程恢复为纯内存读操作。
  - **无每节点额外存储开销**（No per-node storage overhead）——节点结构体无需存放锁对象。

> **脚注 `*`**：为简化讨论，本页假设链表上**唯一**的操作只有插入（`* For simplicity, this slide assumes the *only* operation on the list is insert`）。

---

### Slide 37 · 无锁链表删除操作的并发难题

![Slide 37：无锁链表中并发删除与插入引发的节点丢失竞态](/assets/slides/17_lockfree/slide-37.jpg)

一旦需要同时支持无锁插入与**无锁删除**（Lock-free linked list deletion），数据结构的设计复杂度会骤然攀升：

- **核心难题**：考虑节点 `B` 被删除的同时，另一个线程恰好成功在 `B` 之后插入新节点 `E`（Consider case where B is deleted simultaneously with successful insertion of E after B.）。
- **错误结果**：此时 `B` 确实指向了 `E`，但 `B` 自身已经不在链表之中了！（B now points to E, but B is not in the list!）
- **图示剖析**：
  - 初始链表为 `A -> B -> C -> D -> NULL`。
  - **删除线程**试图删除 `B`：对 `A->next` 执行 CAS，将 `A->next` 从 `B` 原子改为 `C`（图中红色弧线 `A -> C`，原 `A -> B` 边被打上红叉 `X`，标注 `CAS succeeds on A->next`）。
  - **插入线程**试图在 `B` 之后插入 `E`：设置 `E->next = C`，并对 `B->next` 执行 CAS，将 `B->next` 从 `C` 原子改为 `E`（图中红色折线 `B -> E -> C`，标注 `CAS succeeds on B->next`）。
  - 由于两条 CAS 作用在**不同的内存地址**（`&A->next` 与 `&B->next`），两者互不感知且**双双成功**！最终链表变为 `A -> C -> D -> NULL`，刚刚“成功插入”的节点 `E` 被孤立在已摘除的节点 `B` 身后而彻底丢失。
- **延伸阅读（供有兴趣的读者深入了解经典解法）**（For the curious）：
  - Harris 2001. *A Pragmatic Implementation of Non-blocking Linked-Lists*（利用指针最低有效位设置逻辑删除标记位，将删除拆分为“标记 `B->next`”与“物理摘除 `B`”两步，从而阻止并发插入修改已标记节点的 `next` 指针。）
  - Fomitchev 2004. *Lock-free linked lists and skip lists*

---

### Slide 38 · 无锁结构与互斥锁/细粒度锁的性能实测对比

![Slide 38：队列、双端队列与链表的无锁算法与互斥锁/细粒度锁归一化运行时间对比](/assets/slides/17_lockfree/slide-38.jpg)

本页展示了三种经典并发数据结构在不同线程数（$1, 2, 4, 8, 16, 32, 64, 128$ 线程，横轴为对数刻度）下的实测性能对比。纵轴为**归一化运行时间**（Normalized Runtime (x)），即**以使用 `pthread` 互斥锁（pthread mutex locks）的运行时间为 $1.0\times$ 基准**：
- 曲线位于 $1.0$ **以下**：说明该算法比 `pthread` 互斥锁**更快**；
- 曲线位于 $1.0$ **以上**：说明该算法比 `pthread` 互斥锁**更慢**。
- 图例缩写：`lf` = 无锁（“lock free”），`fg` = 细粒度锁（“fine grained lock”）。
- **数据来源**：Hunt 2011. *Characterizing the Performance and Energy Efficiency of Lock-Free Data Structures*。

三张子图的关键数据特征如下表所示：

| 数据结构 | 测试工作负载与实现 | 低线程数（1–2 线程） | 中等线程数（4–16 线程） | 高线程数（32–128 线程） | 核心结论 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Queue（队列）** | `Insertions only (lf)`（实线） | $\approx 1.13\times \sim 1.55\times$ | $\approx 1.04\times \sim 1.45\times$ | 降至 $0.79\times \to 0.51\times$ | 高并发下无锁队列明显反超互斥锁 |
| **Queue（队列）** | `Producer/consumer (lf)`（虚线） | $\approx 1.30\times \sim 1.21\times$ | 骤降至 $0.54\times \sim 0.73\times$ | 维持 $0.45\times \to 0.40\times$ | 4 线程起即持续领先互斥锁约 2 倍 |
| **Queue（队列）** | `Random Operations (lf)`（点线） | $\approx 1.78\times \sim 1.12\times$ | 降至 $0.46\times \sim 0.75\times$ | 稳定在 $0.65\times \sim 0.68\times$ | 4 线程以上稳定优于互斥锁 |
| **Dequeue（双端队列）** | `Insertions only (lf)`（实线） | $\approx 1.62\times \sim 2.01\times$ | 高达 $1.61\times \sim 2.38\times$ | 64–128 线程才降至 $1.01\times \sim 0.92\times$ | 算法本身复杂，绝大多数规模下慢于互斥锁 |
| **Dequeue（双端队列）** | `Producer/consumer (lf)`（虚线） | $\approx 1.50\times \sim 1.94\times$ | 仍达 $1.25\times \sim 1.51\times$ | 32–128 线程降至 $0.68\times \sim 0.71\times$ | 仅在高线程数下展现优势 |
| **Dequeue（双端队列）** | `Random Operations (lf)`（点线） | $\approx 1.76\times \sim 1.13\times$ | $1.01\times \sim 1.41\times$ | 始终维持约 $1.37\times \sim 1.38\times$ | **全线程范围内均慢于简单互斥锁** |
| **Linked List（链表）** | `Insertions only / Random (lf)`（实线/虚线） | 1 线程 $1.32\times \sim 1.62\times$，2 线程即降至 $0.64\times \sim 0.71\times$ | 迅速降至 $0.34\times \to 0.14\times$ | 降至 $0.14\times \to 0.08\times$ | 无锁链表扩展性极佳，128 线程下比全局互斥锁快 **10 倍以上** |
| **Linked List（链表）** | `Insertions only / Random (fg)`（点线/点划线） | 高达 $2.7\times \sim 2.8\times$ | 8–16 线程落至谷底 $0.57\times \sim 0.86\times$ | 32–128 线程急剧反弹至 $3.0\times \sim 3.5\times$ | 逐节点加锁写入开销大，高线程数下严重恶化 |

> **关键洞察**：无锁算法**并非永远更快**！在单线程、低并发或复杂数据结构（如双端队列）下，无锁算法自身为保证正确性引入的 CAS 重试、内存屏障与安全回收开销，完全可能使其慢于简洁的互斥锁。

---

### Slide 39 · 实践视角：为何需要无锁数据结构？

![Slide 39：工程实践视角——何时以及为何使用无锁数据结构](/assets/slides/17_lockfree/slide-39.jpg)

- **本课程的典型性能假设**：在本课程中优化并行程序时，我们通常假设**整台机器仅供你自己的程序独占使用**（only your program is using the machine）：
  - 因为我们的首要目标是极致性能。
  - 这也是科学计算、计算机图形学、大规模数据分析等领域的典型假设。
- **独占环境下的性能现实**：在这些场景下，**编写精良的带锁代码完全可以和无锁代码一样快，甚至更快**（well written code with locks can be as fast (or faster) than lock-free code）。
- **锁机制会遭遇棘手性能问题的典型场景**：
  - 在**多道程序设计**（multi-programmed）环境中，当持有锁的线程正处于临界区内时，可能发生**缺页异常**（page faults）、**操作系统抢占**（pre-emption）等事件。
  - 这会引发操作系统课程中常讨论的一系列严重问题：例如**优先级反转**（priority inversion）、**护航效应**（convoying，大量线程排队阻塞在被换出的持锁线程之后）、以及**线程在临界区内崩溃**（crashing in critical section）导致锁永不释放等。在这些场景下，无锁数据结构的系统级进展保证具有不可替代的工程价值。

---

### Slide 40 · 本讲总结

![Slide 40：本讲核心要点总结](/assets/slides/17_lockfree/slide-40.jpg)

- **使用细粒度锁降低竞争（最大化共享数据结构操作的并行度）**：
  - 但细粒度设计会显著增加代码复杂度（更易引入并发缺陷），并带来额外的执行开销（如逐节点加锁引发的指令数与内存写开销）。
- **无锁数据结构：避免锁相关开销的非阻塞解决方案**：
  - 但正确实现极其棘手——在无锁环境下保障正确性（如处理 ABA 问题、安全内存回收、逻辑删除标记等）本身也伴随着不容忽视的开销。
  - 在现代弱内存一致性（relaxed consistency）硬件上，仍然必须正确插入内存屏障（memory fences）。
- **重要提醒：无锁设计并不能消除竞争**（a lock-free design does not eliminate contention）：
  - 在高竞争场景下，比较并交换（CAS）指令同样会频繁失败，迫使线程进入自旋重试循环。

---

### Slide 41 · 延伸阅读与课程项目建议

![Slide 41：延伸阅读文献、技术博客与课程项目选题建议](/assets/slides/17_lockfree/slide-41.jpg)

- **经典学术论文**：
  - **Michael and Scott 1996.** *Simple, Fast and Practical Non-Blocking and Blocking Concurrent Queue Algorithms*
    - 经典的多读者/多写者（MPMC）无锁队列算法。
  - **Harris 2001.** *A Pragmatic Implementation of Non-Blocking Linked-Lists*
    - 经典的基于逻辑删除标记位的无锁链表实现。
- **推荐技术博客与文章**：
  - [Lock-Free Code: A False Sense of Security (Dr. Dobb's)](http://www.drdobbs.com/cpp/lock-free-code-a-false-sense-of-security/210600279)
  - [Common Pitfalls in Writing Lock-Free Algorithms (MemSQL Blog)](http://developers.memsql.com/blog/common-pitfalls-in-writing-lock-free-algorithms/)
- **关于课程期末项目的选题提示**：
  - 往届学生常常倾向于在课程项目中实现各种无锁数据结构，例如无锁链表、基于跳表的并发映射（如 Java 的 `ConcurrentSkipListMap`）、基于链表的并发集合等。
  - **总体而言，这类项目往往不够深入、也不够有趣**（In general, these projects are not sufficiently detailed and interesting）——课程更鼓励结合实际并行负载、性能瓶颈分析与体系结构优化的综合性项目。
