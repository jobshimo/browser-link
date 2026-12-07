// Shared helpers of the task-bench fixture pages (a fictional "Sample Store").
// Every page reports what its UI did to the fixture server through
// benchPost; the bench judges those records, never the agent's own words.

window.benchPost = (name, body) =>
  fetch('/api/' + name, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json());

// A custom listbox: a button that opens a list of role="option" items.
// Markup: <div class="listbox" data-label="..."><button type="button"></button>
// <ul role="listbox" hidden><li role="option" data-value="..." aria-selected="true">...</li></ul></div>
window.benchListbox = (root) => {
  const button = root.querySelector('button');
  const list = root.querySelector('[role="listbox"]');
  const options = [...list.querySelectorAll('[role="option"]')];
  const label = root.dataset.label;
  let value = (options.find((o) => o.getAttribute('aria-selected') === 'true') ?? options[0])
    .dataset.value;
  button.setAttribute('aria-haspopup', 'listbox');
  const render = () => {
    for (const o of options) o.setAttribute('aria-selected', String(o.dataset.value === value));
    const current = options.find((o) => o.dataset.value === value);
    button.textContent = label + ': ' + current.textContent;
    button.setAttribute('aria-expanded', String(!list.hidden));
  };
  const close = () => {
    list.hidden = true;
    render();
  };
  button.addEventListener('click', () => {
    list.hidden = !list.hidden;
    render();
  });
  for (const o of options) {
    o.tabIndex = -1;
    const choose = () => {
      value = o.dataset.value;
      close();
      button.focus();
    };
    o.addEventListener('click', choose);
    o.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        choose();
      }
    });
  }
  render();
  return {
    get value() {
      return value;
    },
  };
};
