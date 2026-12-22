import type { IR } from "../schema/ir.schema.js";

export const TODO: IR = {
  ui: { t: "box", d: "c", c: [
    { t: "txt", v: "Todo" },
    { t: "inp", id: "new", p: "Task" },
    { t: "btn", id: "submit", l: "Add", a: "addTodo" },
    { t: "lst", id: "items" },
  ] },
  be: [
    { id: "listTodos", op: "get", tbl: "todos", w: { done: false }, ord: { created: "desc" }, lim: 20, auth: true },
    { id: "createTodo", op: "add", tbl: "todos", auth: true, call: "addTodo" },
  ],
};

export const CREATE_TEXT = "제목 텍스트 'Todo', 안내 문구가 'Task'인 입력창, 'Add' 버튼, 빈 목록을 세로로 배치해줘. 로그인한 사용자만 미완료 할 일을 최신순으로 20개까지 조회하고 addTodo로 새 할 일을 추가하게 해줘.";
export const EDIT_TEXT = "Todo 조회 개수를 20개에서 10개로 바꿔줘";

// Reference output for length comparison. The host provides auth, db and React.
export const REFERENCE_CODE = `function Todo() {
  const [items, setItems] = useState([]);
  const [title, setTitle] = useState("");
  async function reload() {
    const result = await fetch("/todos");
    if (result.ok) setItems(await result.json());
  }
  useEffect(() => { reload(); }, []);
  async function addTodo() {
    const response = await fetch("/todos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title })
    });
    if (response.ok) {
      setTitle("");
      await reload();
    }
  }
  return <section>
    <h1>Todo</h1>
    <div><input id="new" placeholder="Task" value={title} onChange={e => setTitle(e.target.value)} /></div>
    <button id="submit" onClick={addTodo}>Add</button>
    <ul id="items">{items.map(item => <li key={item.id}>{item.title}</li>)}</ul>
  </section>;
}
app.get("/todos", requireLogin, async (req, res) => {
  const items = await db.todos.findMany({
    where: { done: false }, orderBy: { created: "desc" }, take: 20
  });
  res.json(items);
});
app.post("/todos", requireLogin, async (req, res) => {
  const title = req.body.title;
  if (typeof title !== "string" || !title.trim()) return res.sendStatus(400);
  const item = await db.todos.create({ data: { title, done: false } });
  res.status(201).json(item);
});`;
