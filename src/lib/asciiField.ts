// A faint field of drifting "clouds" drawn in monospace characters behind
// the home page. Each cell shows the character whose ink matches the
// field's brightness there, from a space up to `@`, so the clouds read as
// denser and lighter patches of text.
//
// It stays out of the content's way: a mask fades it to nothing around
// every text block and the portrait, and halves it below the hero. The
// pointer brightens the cells near it, and a click sends out a ripple.
//
// It waits for the splash, draws at most 30 frames a second, stops while
// it's off screen or the tab is hidden, and draws one still frame for
// anyone who prefers reduced motion.

/** Characters from least to most ink. The first (a space) is never drawn. */
const GLYPHS = ' .:;+*x%#@';
/** Cell height in CSS px; a cell is a little over half as wide. */
const SIZE = 18;
const INK = '#111';
const OPACITY = 0.1;
const SPEED = 0.5;
/** Turns the clouds' fine structure, in degrees. */
const ANGLE = -115;
/** Bigger is larger, softer clouds. */
const SCALE = 2.4;
/** How far apart the empty and dense patches are (1 is the raw field). */
const CONTRAST = 0.7;
/** Fine structure on top of the large forms, 0 to 1. */
const DETAIL = 1;
/** Overall brightness, so how many cells get characters at all. */
const INTENSITY = 0.7;
/** How much the pointer brightens cells within RADIUS px. */
const GLOW = 0.8;
const RADIUS = 200;
/** Masking, in CSS px. The field is clear for CLEARANCE px around text,
 *  then fades in over FEATHER px. Around the portrait it fades in over
 *  HALO px. Below the hero it settles at BELOW of its strength. */
const CLEARANCE = 12;
const FEATHER = 140;
const HALO = 80;
const BELOW = 0.5;
/** It fades in over this many px from the top and bottom of its box. */
const EDGE = 120;
const FPS = 30;
/** Ripples: how fast they spread (px/s), how long they last (s). */
const RIPPLE_SPEED = 420;
const RIPPLE_LIFE = 1.8;
/** The mask is computed on a coarse grid and scaled up smoothly. */
const MASK_STEP = 8;

/** Elements the field clears around. */
const AVOID = '[data-ascii-avoid], [data-feed-card]';
const PORTRAIT = '[data-ascii-portrait]';

type Rect = { l: number; t: number; r: number; b: number };
type Ripple = { x: number; y: number; age: number };

export function asciiField(canvas: HTMLCanvasElement, host: HTMLElement) {
	const ctx = canvas.getContext('2d');
	if (!ctx) return;
	const maskCanvas = document.createElement('canvas');
	const maskCtx = maskCanvas.getContext('2d')!;
	const atlas = document.createElement('canvas');
	const atlasCtx = atlas.getContext('2d')!;

	const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
	const finePointer = matchMedia('(hover: hover) and (pointer: fine)');

	const angle = (ANGLE * Math.PI) / 180;
	const cos = Math.cos(angle);
	const sin = Math.sin(angle);
	const scale = 0.0032 / SCALE;
	const glyphCount = GLYPHS.length;

	let width = 0;
	let height = 0;
	let dpr = 1;
	let cellW = 0;
	let cols = 0;
	let rows = 0;
	let cellMask = new Float32Array(0);
	let time = 0;
	let frame = 0;
	let last = 0;
	let onScreen = true;
	let started = false;

	// The pointer, eased toward where it really is, and how present it is
	// (fades in and out as it enters and leaves the page).
	const pointer = { x: 0, y: 0, inside: false };
	const eased = { x: 0, y: 0, presence: 0, placed: false };
	const ripples: Ripple[] = [];

	function buildAtlas(fontFamily: string) {
		cellW = Math.max(5, Math.round(SIZE * 0.62));
		const pw = Math.ceil(cellW * dpr);
		const ph = Math.ceil(SIZE * dpr);
		atlas.width = pw * glyphCount;
		atlas.height = ph;
		atlasCtx.clearRect(0, 0, atlas.width, atlas.height);
		atlasCtx.font = `400 ${Math.round(SIZE * 0.84 * dpr)}px ${fontFamily}`;
		atlasCtx.textAlign = 'center';
		atlasCtx.textBaseline = 'middle';
		atlasCtx.fillStyle = INK;
		for (let i = 1; i < glyphCount; i++) {
			atlasCtx.fillText(GLYPHS[i], i * pw + pw / 2, ph / 2 + dpr * 0.5);
		}
	}

	/** How strongly the field shows at a point, 0 to 1. */
	function maskAt(
		x: number,
		y: number,
		texts: Rect[],
		portrait: Rect | null,
		heroBottom: number,
	) {
		let d = Infinity;
		for (const t of texts) d = Math.min(d, distanceTo(x, y, t));
		let m = smoothstep(CLEARANCE, CLEARANCE + FEATHER, d);
		if (portrait) m *= smoothstep(0, HALO, distanceTo(x, y, portrait));
		// Soft top and bottom edges, rather than a line where the box starts.
		m *= smoothstep(0, EDGE, y) * smoothstep(0, EDGE, height - y);
		if (y > heroBottom)
			m *= 1 - (1 - BELOW) * smoothstep(heroBottom, heroBottom + 200, y);
		return m;
	}

	function layout() {
		const box = host.getBoundingClientRect();
		width = host.clientWidth;
		height = host.clientHeight;
		dpr = Math.min(2, devicePixelRatio || 1);
		canvas.width = Math.round(width * dpr);
		canvas.height = Math.round(height * dpr);

		const toRect = (r: DOMRect): Rect => ({
			l: r.left - box.left,
			t: r.top - box.top,
			r: r.right - box.left,
			b: r.bottom - box.top,
		});
		const rel = (el: Element) => toRect(el.getBoundingClientRect());
		// Text blocks by their text, not their box: a block-level label is as
		// wide as its column, but its words may only fill a third of it.
		// Only text nodes count, so a decoration inside the block (the
		// heading's particle canvas spills 80px past it) doesn't.
		const range = document.createRange();
		const texts = [...host.querySelectorAll(AVOID)].map((el) => {
			if (!el.matches('[data-ascii-avoid]')) return rel(el);
			const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
			let bounds: Rect | null = null;
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				if (!node.textContent?.trim()) continue;
				range.selectNodeContents(node);
				const r = toRect(range.getBoundingClientRect());
				bounds = bounds
					? {
							l: Math.min(bounds.l, r.l),
							t: Math.min(bounds.t, r.t),
							r: Math.max(bounds.r, r.r),
							b: Math.max(bounds.b, r.b),
						}
					: r;
			}
			return bounds ?? rel(el);
		});
		const portraitEl = host.querySelector(PORTRAIT);
		const portrait = portraitEl ? rel(portraitEl) : null;
		const hero = host.querySelector('#hero');
		const heroBottom = hero ? rel(hero).b : height;

		const fontFamily =
			getComputedStyle(document.documentElement)
				.getPropertyValue('--font-mono')
				.trim() || 'monospace';
		buildAtlas(fontFamily);

		const mw = Math.ceil(width / MASK_STEP);
		const mh = Math.ceil(height / MASK_STEP);
		maskCanvas.width = mw;
		maskCanvas.height = mh;
		const image = maskCtx.createImageData(mw, mh);
		for (let j = 0; j < mh; j++) {
			for (let i = 0; i < mw; i++) {
				const m = maskAt(
					(i + 0.5) * MASK_STEP,
					(j + 0.5) * MASK_STEP,
					texts,
					portrait,
					heroBottom,
				);
				image.data[(j * mw + i) * 4 + 3] = m * 255;
			}
		}
		maskCtx.putImageData(image, 0, 0);

		// Per cell too, so cells that would be masked away aren't drawn.
		cols = Math.ceil(width / cellW);
		rows = Math.ceil(height / SIZE);
		cellMask = new Float32Array(cols * rows);
		for (let j = 0; j < rows; j++) {
			for (let i = 0; i < cols; i++) {
				cellMask[j * cols + i] = maskAt(
					(i + 0.5) * cellW,
					(j + 0.5) * SIZE,
					texts,
					portrait,
					heroBottom,
				);
			}
		}
		draw(0);
	}

	/** The clouds' brightness at a point. */
	function field(x: number, y: number) {
		const u = (x * cos + y * sin) * scale;
		const v = (-x * sin + y * cos) * scale;
		let b =
			0.5 +
			noise(u, v, time * 0.14) * 0.75 +
			noise(u * 2.1 + 9, v * 2.1 - 4, time * 0.2) * 0.3;
		b += noise(u * 4.3 + 31, v * 4.3 - 17, time * 0.35) * DETAIL * 0.55;
		return ((b - 0.5) * CONTRAST + 0.5) * INTENSITY;
	}

	function draw(dt: number) {
		ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx!.globalCompositeOperation = 'source-over';
		ctx!.clearRect(0, 0, width, height);

		for (let i = ripples.length - 1; i >= 0; i--) {
			ripples[i].age += dt;
			if (ripples[i].age > RIPPLE_LIFE) ripples.splice(i, 1);
		}

		const glow = GLOW * eased.presence * 0.38;
		const r2 = RADIUS * RADIUS;
		const pw = Math.ceil(cellW * dpr);
		const ph = Math.ceil(SIZE * dpr);
		ctx!.globalAlpha = OPACITY;
		for (let j = 0; j < rows; j++) {
			const y = (j + 0.5) * SIZE;
			for (let i = 0; i < cols; i++) {
				if (cellMask[j * cols + i] < 0.01) continue;
				const x = (i + 0.5) * cellW;
				let b = field(x, y);
				if (glow) {
					const dx = x - eased.x;
					const dy = y - eased.y;
					const q = dx * dx + dy * dy;
					if (q < r2 * 4) b += glow * Math.exp(-q / r2);
				}
				for (const r of ripples) {
					const w = (Math.hypot(x - r.x, y - r.y) - r.age * RIPPLE_SPEED) / 46;
					b += 0.75 * Math.exp(-w * w) * (1 - r.age / RIPPLE_LIFE);
				}
				if (b <= 0) continue;
				const g = Math.min(glyphCount - 1, (b * glyphCount) | 0);
				if (g === 0) continue;
				ctx!.drawImage(
					atlas,
					g * pw,
					0,
					pw,
					ph,
					i * cellW,
					j * SIZE,
					cellW,
					SIZE,
				);
			}
		}
		ctx!.globalAlpha = 1;

		// Keep only what the mask lets through, with soft edges.
		ctx!.globalCompositeOperation = 'destination-in';
		ctx!.imageSmoothingEnabled = true;
		ctx!.drawImage(maskCanvas, 0, 0, width, height);
		ctx!.globalCompositeOperation = 'source-over';
	}

	function tick(now: number) {
		frame = requestAnimationFrame(tick);
		if (now - last < 1000 / FPS - 2) return;
		const dt = Math.min(0.05, (now - last) / 1000);
		last = now;
		time += dt * SPEED;

		const k = Math.min(1, dt * 14);
		if (pointer.inside && !eased.placed) {
			eased.x = pointer.x;
			eased.y = pointer.y;
			eased.placed = true;
		}
		eased.x += (pointer.x - eased.x) * k;
		eased.y += (pointer.y - eased.y) * k;
		eased.presence +=
			((pointer.inside ? 1 : 0) - eased.presence) * Math.min(1, dt * 4);

		draw(dt);
	}

	/** Animate if it should, otherwise hold a still frame. */
	function update() {
		cancelAnimationFrame(frame);
		frame = 0;
		if (!started) return;
		if (reducedMotion.matches) {
			eased.presence = 0;
			ripples.length = 0;
			draw(0);
			return;
		}
		if (document.hidden || !onScreen) return;
		last = performance.now();
		frame = requestAnimationFrame(tick);
	}

	function locate(event: PointerEvent) {
		const box = host.getBoundingClientRect();
		pointer.x = event.clientX - box.left;
		pointer.y = event.clientY - box.top;
		pointer.inside = true;
	}

	addEventListener('pointermove', (event) => {
		if (finePointer.matches) locate(event);
	});
	addEventListener('pointerdown', (event) => {
		if (!finePointer.matches || reducedMotion.matches) return;
		locate(event);
		const target = event.target as Element | null;
		if (
			target?.closest(
				'a, button, input, textarea, select, label, [data-ascii-portrait]',
			)
		)
			return;
		ripples.push({ x: pointer.x, y: pointer.y, age: 0 });
		if (ripples.length > 4) ripples.shift();
	});
	document.documentElement.addEventListener(
		'pointerleave',
		() => (pointer.inside = false),
	);
	addEventListener('blur', () => (pointer.inside = false));

	let pending = 0;
	new ResizeObserver(() => {
		cancelAnimationFrame(pending);
		pending = requestAnimationFrame(layout);
	}).observe(host);
	new IntersectionObserver(([entry]) => {
		onScreen = entry.isIntersecting;
		update();
	}).observe(host);
	document.addEventListener('visibilitychange', update);
	reducedMotion.addEventListener('change', update);

	async function start() {
		const fontFamily =
			getComputedStyle(document.documentElement)
				.getPropertyValue('--font-mono')
				.trim() || 'monospace';
		try {
			await document.fonts.load(`400 ${SIZE}px ${fontFamily}`);
		} catch {}
		started = true;
		layout();
		canvas.dataset.ready = '';
		update();
		// Text can move once every font has loaded.
		document.fonts.ready.then(layout);
	}

	// Wait for the splash to finish, so the two don't play at once.
	const root = document.documentElement;
	if ('splash' in root.dataset) {
		const watcher = new MutationObserver(() => {
			if ('splash' in root.dataset) return;
			watcher.disconnect();
			start();
		});
		watcher.observe(root, {
			attributes: true,
			attributeFilter: ['data-splash'],
		});
	} else {
		start();
	}
}

function smoothstep(a: number, b: number, x: number) {
	const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
	return t * t * (3 - 2 * t);
}

function distanceTo(x: number, y: number, r: Rect) {
	return Math.hypot(
		Math.max(r.l - x, 0, x - r.r),
		Math.max(r.t - y, 0, y - r.b),
	);
}

// Improved Perlin noise, with a fixed permutation so the field looks the
// same on every visit.
const perm = new Uint8Array(512);
{
	let seed = 1889;
	const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
	const p = [...Array(256).keys()];
	for (let i = 255; i > 0; i--) {
		const j = (random() * (i + 1)) | 0;
		[p[i], p[j]] = [p[j], p[i]];
	}
	for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
}

const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
const lerp = (a: number, b: number, t: number) => a + t * (b - a);

function grad(hash: number, x: number, y: number, z: number) {
	const h = hash & 15;
	const u = h < 8 ? x : y;
	const v = h < 4 ? y : h === 12 || h === 14 ? x : z;
	return (h & 1 ? -u : u) + (h & 2 ? -v : v);
}

function noise(x: number, y: number, z: number) {
	const fx = Math.floor(x);
	const fy = Math.floor(y);
	const fz = Math.floor(z);
	const X = fx & 255;
	const Y = fy & 255;
	const Z = fz & 255;
	x -= fx;
	y -= fy;
	z -= fz;
	const u = fade(x);
	const v = fade(y);
	const w = fade(z);
	const A = perm[X] + Y;
	const AA = perm[A] + Z;
	const AB = perm[A + 1] + Z;
	const B = perm[X + 1] + Y;
	const BA = perm[B] + Z;
	const BB = perm[B + 1] + Z;
	return lerp(
		lerp(
			lerp(grad(perm[AA], x, y, z), grad(perm[BA], x - 1, y, z), u),
			lerp(grad(perm[AB], x, y - 1, z), grad(perm[BB], x - 1, y - 1, z), u),
			v,
		),
		lerp(
			lerp(
				grad(perm[AA + 1], x, y, z - 1),
				grad(perm[BA + 1], x - 1, y, z - 1),
				u,
			),
			lerp(
				grad(perm[AB + 1], x, y - 1, z - 1),
				grad(perm[BB + 1], x - 1, y - 1, z - 1),
				u,
			),
			v,
		),
		w,
	);
}
