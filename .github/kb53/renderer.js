const canvas = document.querySelector('canvas');
const context = canvas.getContext('2d', { willReadFrequently: true });
let painting = false;
let generation = 0;
let frames = [];
let gesture;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const point = event => {
  const box = canvas.getBoundingClientRect();
  return [Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)),
    Math.max(0, Math.min(1, (event.clientY - box.top) / box.height))];
};
canvas.addEventListener('pointerdown', e => {
  canvas.focus();
  canvas.setPointerCapture(e.pointerId);
  gesture = point(e);
});
canvas.addEventListener('pointerup', e => {
  if (!gesture) return;
  const end = point(e);
  const begin = gesture;
  gesture = undefined;
  const drag = Math.hypot(end[0] - begin[0], end[1] - begin[1]) > 0.02;
  void spike.input(drag ? 'swipe' : 'tap', drag ? [...begin, ...end] : end);
});
canvas.addEventListener('pointercancel', () => { gesture = undefined; });
canvas.addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  if (e.key === 'Backspace') {
    e.preventDefault();
    void spike.input('backspace');
  } else if (e.key.length === 1) {
    e.preventDefault();
    void spike.input('text', e.key);
  }
});
document.querySelector('#home').onclick = () => spike.input('home');
window.startFrames = () => {
  if (painting) return;
  painting = true;
  const current = ++generation;
  const pull = async () => {
    let seq = 0;
    while (painting && current === generation) {
      const started = performance.now();
      const frame = await spike.frame();
      if (!painting || current !== generation) return;
      if (!frame) { await delay(16); continue; }
      const bytes = Uint8Array.from(frame.bytes);
      if (frame.seq <= seq) throw Error('stale sequence');
      seq = frame.seq;
      const blob = new Blob([bytes], { type:'image/jpeg' });
      const image = await createImageBitmap(blob);
      if (!painting || current !== generation) { image.close(); return; }
      const scale = Math.min(1, 960 / image.height);
      const w = Math.round(image.width * scale), h = Math.round(image.height * scale);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      context.drawImage(image, 0, 0, w, h);
      image.close();
      const t = performance.now();
      const sample = context.getImageData(Math.floor(w*0.5), Math.floor(h*0.16), 1, 1).data;
      frames.push({ t, sample: Array.from(sample), bytes:bytes.byteLength, duration:t-started,
        unique:frame.unique, capture: frame.capture });
    }
  };
  void pull();
};
window.stopFrames = async () => {
  painting = false;
  generation += 1;
  await spike.stop();
  canvas.getContext('2d').clearRect(0,0,canvas.width,canvas.height);
};
window.clearStats = () => { frames = []; };
window.getStats = () => frames;
window.exercise = (action, payload) => spike.input(action, payload);
const color = sample => !sample ? 'missing' :
  (sample[0]>155 && sample[2]<120 ? 'orange' : sample[2]>155 && sample[0]<110 ? 'blue' : 'other');
window.timedTap = async coords => {
  const initial = color(frames.at(-1)?.sample);
  const began = performance.now();
  const startIndex = frames.length;
  const result = spike.input('tap', coords);
  let visible = null;
  while (performance.now()-began<2000) {
    const changed=frames.slice(startIndex).find(frame => {
      const next=color(frame.sample);
      return next!==initial && (next==='orange'||next==='blue') && initial!=='other' && initial!=='missing';
    });
    if (changed) { visible=changed.t-began; break; }
    await delay(10);
  }
  return {initial,visibleMs:visible,reply:await result};
};
