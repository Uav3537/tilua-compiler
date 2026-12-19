local __NAME__ = {}

-- `table.move`, which Lua 5.1 does not have.
local __NAME___move = table.move or function(from, first, last, at, to)
	for i = first, last do
		to[at + i - first] = from[i]
	end
	return to
end

-- Whether `flat` takes `value` apart: an array, not an object it would lose the
-- members of. An empty table nothing wrote down counts as an array, as the ones
-- an engine answers with (`GetChildren()`) are.
local function __NAME___isList(value)
	if type(value) ~= "table" then
		return false
	end
	return __ARRAYS__[value] or getmetatable(value) == nil and (#value > 0 or next(value) == nil)
end

function __NAME__.find(t, test)
	for i = 1, #t do
		if test(t[i], i, t) then
			return t[i]
		end
	end
	return nil
end

function __NAME__.findIndex(t, test)
	for i = 1, #t do
		if test(t[i], i, t) then
			return i
		end
	end
	return nil
end

function __NAME__.findLast(t, test)
	for i = #t, 1, -1 do
		if test(t[i], i, t) then
			return t[i]
		end
	end
	return nil
end

function __NAME__.findLastIndex(t, test)
	for i = #t, 1, -1 do
		if test(t[i], i, t) then
			return i
		end
	end
	return nil
end

function __NAME__.filter(t, test)
	local out = __ARRAY__({})
	for i = 1, #t do
		if test(t[i], i, t) then
			out[#out + 1] = t[i]
		end
	end
	return out
end

function __NAME__.map(t, transform)
	local out = __ARRAY__({})
	for i = 1, #t do
		out[i] = transform(t[i], i, t)
	end
	return out
end

function __NAME__.forEach(t, visit)
	for i = 1, #t do
		visit(t[i], i, t)
	end
end

function __NAME__.some(t, test)
	for i = 1, #t do
		if test(t[i], i, t) then
			return true
		end
	end
	return false
end

function __NAME__.every(t, test)
	for i = 1, #t do
		if not test(t[i], i, t) then
			return false
		end
	end
	return true
end

-- With no initial value the first element is the total, as in JavaScript: an
-- initial value written as `nil` is one all the same, so it is counted.
function __NAME__.reduce(t, step, ...)
	local total, from = ..., 1
	if select("#", ...) == 0 then
		if #t == 0 then
			error("reduce of an empty array with no initial value", 2)
		end
		total, from = t[1], 2
	end
	for i = from, #t do
		total = step(total, t[i], i, t)
	end
	return total
end

function __NAME__.reduceRight(t, step, ...)
	local total, from = ..., #t
	if select("#", ...) == 0 then
		if #t == 0 then
			error("reduceRight of an empty array with no initial value", 2)
		end
		total, from = t[#t], #t - 1
	end
	for i = from, 1, -1 do
		total = step(total, t[i], i, t)
	end
	return total
end

function __NAME__.includes(t, value)
	for i = 1, #t do
		if t[i] == value then
			return true
		end
	end
	return false
end

function __NAME__.indexOf(t, value, start)
	for i = start or 1, #t do
		if t[i] == value then
			return i
		end
	end
	return nil
end

function __NAME__.lastIndexOf(t, value, start)
	for i = math.min(start or #t, #t), 1, -1 do
		if t[i] == value then
			return i
		end
	end
	return nil
end

-- Counting from 1, and back from the last when negative.
function __NAME__.at(t, index)
	if index < 0 then index = #t + index + 1 end
	return t[index]
end

function __NAME__.join(t, separator)
	local out = {}
	for i = 1, #t do
		out[i] = tostring(t[i])
	end
	return table.concat(out, separator or ",")
end

function __NAME__.concat(t, ...)
	local out = __ARRAY__({})
	__NAME___move(t, 1, #t, 1, out)
	for i = 1, select("#", ...) do
		local part = select(i, ...)
		__NAME___move(part, 1, #part, #out + 1, out)
	end
	return out
end

-- An inclusive range, as `string.sub` takes: `slice(2, 3)` is the second and
-- third elements, and a negative counts back from the last.
function __NAME__.slice(t, start, stop)
	local n = #t
	local from = start or 1
	local to = stop or n
	if from < 0 then from = n + from + 1 end
	if to < 0 then to = n + to + 1 end
	if from < 1 then from = 1 end
	if to > n then to = n end
	local out = __ARRAY__({})
	for i = from, to do
		out[#out + 1] = t[i]
	end
	return out
end

function __NAME__.keys(t)
	local out = __ARRAY__({})
	for i = 1, #t do
		out[i] = i
	end
	return out
end

function __NAME__.values(t)
	local out = __ARRAY__({})
	for i = 1, #t do
		out[i] = t[i]
	end
	return out
end

function __NAME__.entries(t)
	local out = __ARRAY__({})
	for i = 1, #t do
		out[i] = __ARRAY__({ i, t[i] })
	end
	return out
end

-- `Object.fromEntries`: each `[key, value]` pair a member of a new table,
-- a later pair over an earlier one of the same key.
function __NAME__.fromEntries(t)
	local out = {}
	for i = 1, #t do
		local entry = t[i]
		out[entry[1]] = entry[2]
	end
	return out
end

-- One level, as JavaScript's `flat()` does by default.
function __NAME__.flat(t)
	local out = __ARRAY__({})
	for i = 1, #t do
		local value = t[i]
		if __NAME___isList(value) then
			__NAME___move(value, 1, #value, #out + 1, out)
		else
			out[#out + 1] = value
		end
	end
	return out
end

function __NAME__.flatMap(t, transform)
	local out = __ARRAY__({})
	for i = 1, #t do
		local value = transform(t[i], i, t)
		if __NAME___isList(value) then
			__NAME___move(value, 1, #value, #out + 1, out)
		else
			out[#out + 1] = value
		end
	end
	return out
end

function __NAME__.reverse(t)
	local n = #t
	for i = 1, math.floor(n / 2) do
		t[i], t[n - i + 1] = t[n - i + 1], t[i]
	end
	return t
end

function __NAME__.sort(t, compare)
	if compare then
		table.sort(t, compare)
	else
		table.sort(t)
	end
	return t
end

function __NAME__.toReversed(t)
	local n = #t
	local out = __ARRAY__({})
	for i = 1, n do
		out[i] = t[n - i + 1]
	end
	return out
end

function __NAME__.toSorted(t, compare)
	local out = __ARRAY__(__NAME___move(t, 1, #t, 1, {}))
	if compare then
		table.sort(out, compare)
	else
		table.sort(out)
	end
	return out
end

-- Both ends included, as `slice` counts them.
function __NAME__.fill(t, value, start, stop)
	local n = #t
	local from = start or 1
	local to = stop or n
	if from < 0 then from = n + from + 1 end
	if to < 0 then to = n + to + 1 end
	for i = math.max(from, 1), math.min(to, n) do
		t[i] = value
	end
	return t
end

function __NAME__.splice(t, start, count, ...)
	local n = #t
	local from = start
	if from < 0 then from = n + from + 1 end
	from = math.max(1, math.min(from, n + 1))
	local left = n - from + 1
	local taken = math.max(0, math.min(count or left, left))
	local added = select("#", ...)
	local out = __ARRAY__(__NAME___move(t, from, from + taken - 1, 1, {}))
	if added ~= taken then
		-- Through a copy: the two ranges overlap, which the fallback for
		-- `table.move` does not allow for.
		local rest = __NAME___move(t, from + taken, n, 1, {})
		__NAME___move(rest, 1, #rest, from + added, t)
		for i = n, n - taken + added + 1, -1 do
			t[i] = nil
		end
	end
	for i = 1, added do
		t[from + i - 1] = (select(i, ...))
	end
	return out
end

function __NAME__.push(t, ...)
	local n = #t
	for i = 1, select("#", ...) do
		t[n + i] = select(i, ...)
	end
	return #t
end

function __NAME__.pop(t)
	local n = #t
	local last = t[n]
	t[n] = nil
	return last
end

function __NAME__.shift(t)
	return table.remove(t, 1)
end

function __NAME__.unshift(t, ...)
	for i = select("#", ...), 1, -1 do
		table.insert(t, 1, (select(i, ...)))
	end
	return #t
end
