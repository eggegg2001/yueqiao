// Storage updates can arrive many times per second. Keep cards, controls and
// icons mounted so their focus, hover state and in-flight animations survive.
const rendered = new WeakMap();

function patchNode(node, next) {
  if (node.nodeType !== next.nodeType || node.nodeName !== next.nodeName) {
    node.replaceWith(next);
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    if (node.nodeValue !== next.nodeValue) node.nodeValue = next.nodeValue;
    return;
  }
  for (const {name} of [...node.attributes]) if (!next.hasAttribute(name)) node.removeAttribute(name);
  for (const {name,value} of next.attributes) if (node.getAttribute(name) !== value) node.setAttribute(name,value);
  const children = [...node.childNodes], incoming = [...next.childNodes];
  for (let i=0; i<Math.max(children.length,incoming.length); i++) {
    if (!incoming[i]) children[i].remove();
    else if (!children[i]) node.append(incoming[i]);
    else patchNode(children[i],incoming[i]);
  }
}

export function updateTaskList(list, cards) {
  const existing = new Map([...list.children].filter(node=>node.dataset.taskId).map(node=>[node.dataset.taskId,node]));
  for (const node of [...list.children]) if (!existing.has(node.dataset.taskId) && (cards.length || !node.matches('.empty'))) node.remove();
  for (const [index,{id,html}] of cards.entries()) {
    let node = existing.get(id);
    if (!node || rendered.get(node) !== html) {
      const template = document.createElement('template');
      template.innerHTML = html;
      const next = template.content.firstElementChild;
      if (node) patchNode(node,next);
      else node = next;
      rendered.set(node,html);
    }
    // insertBefore only when order actually changed; moving a focused card can
    // otherwise reset focus and CSS transitions even if its contents are equal.
    if (list.children[index] !== node) list.insertBefore(node,list.children[index] || null);
    existing.delete(id);
  }
  for (const node of existing.values()) node.remove();
  if (!cards.length && !list.querySelector('.empty')) {
    const empty = document.createElement('div');
    empty.className = 'empty';empty.textContent = '暂无任务';list.append(empty);
  }
}
