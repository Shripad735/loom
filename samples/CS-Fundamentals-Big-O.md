# Big-O Notation

Big-O describes how an algorithm's running time grows as its input size **n** increases. It ignores constant factors and lower-order terms, so `3n² + 2n + 7` is simply **O(n²)**.

## Common growth rates

| Complexity | Name | Everyday example |
| --- | --- | --- |
| O(1) | Constant | Reading `array[i]` |
| O(log n) | Logarithmic | Binary search |
| O(n) | Linear | Scanning a list |
| O(n log n) | Linearithmic | Merge sort |
| O(n²) | Quadratic | Nested loops |

## Binary search — O(log n)

```python
def binary_search(items, target):
    low, high = 0, len(items) - 1
    while low <= high:
        mid = (low + high) // 2
        if items[mid] == target:
            return mid
        if items[mid] < target:
            low = mid + 1
        else:
            high = mid - 1
    return -1
```

## Space complexity

- An **in-place** algorithm uses O(1) extra memory.
- **Merge sort** needs O(n) extra space for its merged output.

> Rule of thumb: count the steps and the extra memory as a function of *n*, then keep only the dominant term.

### Checklist for analysing an algorithm

- [x] Identify the input size *n*
- [x] Count operations in the worst case
- [ ] Note any extra memory used
- [ ] Drop constants and lower-order terms

---

*Big-O is about growth, not raw speed — an O(n²) algorithm can still beat an O(n log n) one when n is small.*[^1]

[^1]: Asymptotic analysis only describes behaviour as n becomes large.
