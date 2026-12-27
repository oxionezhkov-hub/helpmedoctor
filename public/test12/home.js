const examples = [
  ['miron','Мирон, 47 лет','Доктор, жжёт под ложечкой уже третью неделю. Сил нет.',[
    ['Когда сильнее жжёт?', 'Натощак хуже, поем — отпускает.'],
    ['Какие лекарства принимаете?', 'От спины пью ибупрофен, месяц уже.']]],
  ['anna','Анна, 25 лет','К вечеру голос садится. Вчера еле закончила занятие.',[
    ['Когда это началось?', 'В понедельник после первой пары.'],
    ['Что меняется к утру?', 'Утром говорю как обычно, а к обеду снова хрипну.']]],
  ['vera','Вера, 63 года','Стало трудно застёгивать пуговицы по утрам.',[
    ['Что мешает застегнуть пуговицы?', 'Пальцы плохо сгибаются, как будто деревянные.'],
    ['Как долго это продолжается?', 'Уже месяц. Обычно к завтраку становится легче.']]]
];
const byId = id => document.getElementById(id);
let index = 0;
function select(delta) {
  index = (index + delta + examples.length) % examples.length;
  const [photo, name, complaint] = examples[index];
  byId('photo').src = '/test12/' + photo + '.webp';
  byId('person').textContent = name;
  byId('complaint').textContent = complaint;
}
byId('next').onclick = () => select(1);
byId('prev').onclick = () => select(-1);
const dialog = document.querySelector('dialog');
function practice() {
  const [, name, complaint, options] = examples[index];
  byId('name').textContent = name;
  byId('quote').textContent = complaint;
  byId('answer').textContent = '';
  byId('questions').replaceChildren(...options.map(([question, answer]) => {
    const button = document.createElement('button');
    button.textContent = question;
    button.onclick = () => {
      for (const other of byId('questions').children) other.setAttribute('aria-pressed', other === button);
      byId('answer').textContent = name.split(',')[0] + ' — ' + answer;
    };
    return button;
  }));
  dialog.showModal();
}
byId('ask').onclick = byId('practice').onclick = practice;
byId('close').onclick = () => dialog.close();
function menu(open) {
  byId('menu').setAttribute('aria-expanded', open);
  byId('links').classList.toggle('open', open);
}
byId('menu').onclick = () => menu(!byId('links').classList.contains('open'));
byId('links').onclick = () => menu(false);
document.addEventListener('keydown', e => { if (e.key === 'Escape') menu(false); });
