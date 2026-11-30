(function() {
	// shared/avatarBots.ts
	var AVATAR_MASKS = {
		round: [
			"...####..",
			".#######.",
			".########",
			"###o##o##",
			"###o##o##",
			"#########",
			"########.",
			".#######.",
			"..####..."
		],
		wide: [
			".........",
			".........",
			"..######.",
			".########",
			"###o##o##",
			"###o##o##",
			"#########",
			".#######.",
			"........."
		],
		square: [
			".........",
			".######..",
			".#######.",
			".#######.",
			".##o##o#.",
			".##o##o#.",
			".#######.",
			".#######.",
			"..######."
		],
		tall: [
			"...###...",
			"..#####..",
			"..#o#o#..",
			"..#o#o#..",
			"..#####..",
			"..#####..",
			"..#####..",
			"..#####..",
			"..#####.."
		],
		capsule: [
			"...####..",
			"..######.",
			".#######.",
			".#o##o##.",
			".#o##o##.",
			".#######.",
			".#######.",
			".######..",
			"..####..."
		],
		dome: [
			".........",
			"...###...",
			"..#####..",
			".#######.",
			"##o##o###",
			"##o##o###",
			"#########",
			"#########",
			"........."
		],
		antenna: [
			".....#...",
			"....#....",
			"..#####..",
			".#######.",
			".##o##o#.",
			".##o##o#.",
			".#######.",
			".#######.",
			"..#####.."
		],
		ears: [
			".##...##.",
			".###.###.",
			".#######.",
			".#######.",
			".##o##o#.",
			".##o##o#.",
			".#######.",
			".#######.",
			"..#####.."
		],
		visor: [
			"..#####..",
			".#######.",
			"#########",
			"##ooooo##",
			"#########",
			"#########",
			"#########",
			".#######.",
			"..#####.."
		],
		horned: [
			"#.......#",
			".#.....#.",
			".#######.",
			".#######.",
			".##o##o#.",
			".##o##o#.",
			".#######.",
			"..#####..",
			"...###..."
		],
		peak: [
			"....#....",
			"...###...",
			"..#####..",
			".#######.",
			"##o##o###",
			"##o##o###",
			"#########",
			".#######.",
			".#######."
		],
		lean: [
			"...#####.",
			"..######.",
			"..#######",
			".##o##o##",
			".##o##o#.",
			".#######.",
			"########.",
			"#######..",
			".#####..."
		]
	};
	var PITCH = 32 / 9;
	// shared/avatar.ts
	/**
	* Every shape that can be drawn. The Block is the SuperAgent's (ACH-D60); the Cloud was, and stays
	* for agents that already have it. AGENT_SHAPES are the ones agents are given.
	*/
	var AVATAR_SHAPES = [
		"disc",
		"pentagon",
		"pick",
		"tile",
		"dome",
		"bean",
		"arch",
		"almond",
		"slice",
		"bucket",
		"kite",
		"cloud",
		"block"
	];
	/** Eighteen colours: the first twelve as before, and six added with the bot heads (ACH-D158). */
	var AVATAR_COLORS = [
		"teal",
		"orange",
		"indigo",
		"violet",
		"rose",
		"amber",
		"green",
		"sky",
		"coral",
		"slate",
		"olive",
		"plum",
		"red",
		"yellow",
		"mint",
		"cyan",
		"magenta",
		"pink"
	];
	AVATAR_SHAPES.filter((shape) => shape !== "cloud" && shape !== "block");
	AVATAR_SHAPES.filter((shape) => shape !== "block");
	/**
	* The SuperAgent's own look, the same everywhere: the Block, drawn in ink (the theme's text colour,
	* eyes in the page colour; AVATAR_LEAD_INK) where every agent has a colour (ACH-43, ACH-D60). Its
	* colour is only what stands for it where one colour is needed (the Work graph's owner colour).
	*/
	var SUPER_LOOK = {
		shape: "block",
		color: "violet",
		eyes: "round"
	};
	AVATAR_COLORS.slice(0, 12);
	/** Twelve silhouettes on a 32-unit grid: polygons with rounded corners, already tilted. */
	var AVATAR_PATH = {
		disc: "M8.52 4.35C11.38 2.77 15.14 1.97 18.40 2.25L18.40 2.25C21.66 2.53 24.84 4.20 26.78 6.65L26.78 6.65C28.72 9.10 30.04 12.47 30.25 15.50L30.25 15.50C30.47 18.54 29.43 22.00 27.51 24.61L27.51 24.61C25.60 27.22 22.44 29.08 19.19 29.51L19.19 29.51C15.94 29.94 12.16 29.42 9.24 28.15L9.24 28.15C6.32 26.87 3.93 24.30 2.96 21.38L2.96 21.38C1.99 18.46 1.87 14.81 2.65 11.78L2.65 11.78C3.42 8.76 5.65 5.93 8.52 4.35Z",
		pentagon: "M13.38 3.70C16.11 2.27 19.12 2.73 21.30 4.89L26.37 9.90C28.56 12.07 29.11 15.10 27.82 17.89L24.02 26.10C22.73 28.89 20.07 30.33 17.03 29.89L9.23 28.75C6.19 28.31 4.10 26.17 3.73 23.12L2.69 14.51C2.33 11.46 3.77 8.71 6.50 7.29Z",
		pick: "M4.70 8.01C3.41 3.91 5.21 1.89 9.43 2.68L21.52 4.95C26.39 5.86 27.59 8.88 24.68 12.89L15.57 25.43C13.24 28.63 11.09 28.28 9.90 24.50Z",
		tile: "M3.31 14.49C2.28 9.91 4.44 6.41 9.00 5.27L17.22 3.23C21.78 2.09 25.26 4.19 26.38 8.75L28.53 17.47C29.66 22.03 27.56 25.51 23.00 26.63L14.28 28.79C9.72 29.91 6.30 27.79 5.27 23.22Z",
		dome: "M4.95 25.29C2.75 24.94 1.66 23.38 2.08 21.20L2.53 18.84C3.23 15.19 5.02 11.32 7.23 8.66L7.23 8.66C9.45 6.01 12.48 4.10 15.20 3.64L15.20 3.64C17.92 3.17 20.99 3.80 23.28 5.28L23.28 5.28C25.57 6.75 27.67 9.58 28.79 12.70L28.79 12.70C29.91 15.83 30.30 19.90 29.80 23.43L29.50 25.55C29.19 27.76 27.65 28.89 25.45 28.54Z",
		bean: "M2.64 19.08C1.87 15.99 2.48 13.05 4.25 11.36L4.25 11.36C6.02 9.67 9.48 8.04 13.37 7.07L14.13 6.88C18.02 5.91 21.86 5.82 24.26 6.63L24.26 6.63C26.65 7.44 28.59 9.83 29.36 12.92L29.36 12.92C30.13 16.01 29.52 18.95 27.75 20.64L27.75 20.64C25.98 22.33 22.52 23.96 18.63 24.93L17.87 25.12C13.98 26.09 10.14 26.18 7.74 25.37L7.74 25.37C5.35 24.56 3.41 22.17 2.64 19.08Z",
		arch: "M13.39 29.68C11.41 30.25 9.81 29.40 9.18 27.43L6.72 19.70C5.55 16.02 5.08 12.15 5.50 9.52L5.50 9.52C5.92 6.89 7.09 4.54 8.59 3.34L8.59 3.34C10.09 2.14 12.18 1.54 14.08 1.76L14.08 1.76C15.99 1.98 18.23 3.35 19.98 5.37L19.98 5.37C21.73 7.38 23.39 10.91 24.35 14.65L26.35 22.51C26.86 24.51 25.96 26.08 23.98 26.65Z",
		almond: "M4.32 29.38C2.51 29.44 1.52 28.37 1.71 26.57L2.24 21.62C2.76 16.74 5.11 11.94 8.42 8.98L8.42 8.98C11.73 6.02 16.95 3.89 22.18 3.37L27.69 2.81C29.50 2.63 30.49 3.63 30.30 5.43L29.76 10.67C29.24 15.71 26.99 20.73 23.86 23.86L23.86 23.86C20.73 26.99 15.50 29.02 10.10 29.20Z",
		slice: "M3.99 5.29C4.19 2.88 5.80 1.42 8.22 1.45L10.31 1.48C14.02 1.54 18.16 2.59 21.19 4.26L21.19 4.26C24.23 5.93 26.80 9.00 27.98 12.34L27.98 12.34C29.15 15.67 29.50 20.16 28.91 24.16L28.53 26.74C28.18 29.13 26.49 30.41 24.09 30.11L6.01 27.83C3.61 27.53 2.26 25.86 2.46 23.45Z",
		bucket: "M4.21 9.77C4.65 6.08 7.16 3.46 10.83 2.89L14.32 2.33C17.99 1.75 21.09 3.51 22.49 6.95L27.68 19.68C29.28 23.61 27.69 26.43 23.50 27.11L8.50 29.52C4.31 30.19 2.05 28.02 2.55 23.81Z",
		kite: "M10.11 6.72C11.75 3.42 14.80 2.37 18.13 3.96L23.82 6.67C27.50 8.43 28.65 11.75 26.82 15.40L21.89 25.28C20.25 28.58 17.20 29.63 13.87 28.04L8.18 25.33C4.50 23.57 3.35 20.25 5.18 16.60Z",
		cloud: "M5.50 25.25C3.95 23.23 3.10 20.67 3.25 18.50L3.26 18.39C3.41 16.29 4.36 14.34 5.75 13.25L6.26 12.85C7.34 12.01 8.20 10.69 8.53 9.37L8.75 8.50C9.21 6.64 10.54 5.03 12.25 4.25L12.25 4.25C13.96 3.48 15.86 3.48 17.25 4.25L17.93 4.63C18.90 5.17 19.98 5.33 20.75 5.05L20.75 5.05C21.52 4.77 22.95 5.15 24.50 6.05L24.50 6.05C26.05 6.95 27.04 8.54 27.10 10.25L27.11 10.60C27.17 12.09 27.68 13.77 28.47 15.04L28.60 15.25C29.47 16.64 29.81 18.73 29.50 20.75L29.50 20.75C29.19 22.77 28.05 24.76 26.50 26.00L26.50 26.00C24.95 27.24 22.10 28.06 19.00 28.16L13.00 28.34C9.90 28.44 7.05 27.27 5.50 25.25Z",
		block: "M8.8 3.4C12.5 2.7 16.2 2.6 19.6 2.9C23.4 3.3 26.4 6.2 26.3 10.0L25.9 20.6C25.7 25.3 22.4 28.7 17.6 29.1C14.5 29.4 11.4 29.3 8.6 28.9C7.0 28.7 6.0 27.6 6.0 26.0C5.7 19.4 5.6 12.0 6.2 5.9C6.3 4.6 7.4 3.7 8.8 3.4Z"
	};
	/** How far each body is tilted, in degrees; its eyes turn with it (avatarEyeTurn). */
	var AVATAR_TILT = {
		disc: -12,
		pentagon: 10,
		pick: 14,
		tile: -9,
		dome: 8,
		bean: -14,
		arch: -16,
		almond: 0,
		slice: 6,
		bucket: -7,
		kite: 4,
		cloud: -6,
		block: 0
	};
	/** Where the eyes sit on each silhouette: high and to one side (the eye style moves them off it). */
	var AVATAR_EYE_AT = {
		disc: {
			x: 19.24,
			y: 11.3
		},
		pentagon: {
			x: 18.8,
			y: 15.48
		},
		pick: {
			x: 16.2,
			y: 10.83
		},
		tile: {
			x: 18.66,
			y: 12.48
		},
		dome: {
			x: 20.93,
			y: 14.87
		},
		bean: {
			x: 20.63,
			y: 12.32
		},
		arch: {
			x: 15.27,
			y: 9.47
		},
		almond: {
			x: 19.14,
			y: 13.08
		},
		slice: {
			x: 11.39,
			y: 19.15
		},
		bucket: {
			x: 16.67,
			y: 12.72
		},
		kite: {
			x: 18.95,
			y: 13.44
		},
		cloud: {
			x: 19,
			y: 16.6
		},
		block: {
			x: 15.8,
			y: 10.8
		}
	};
	/** Eye placements: the gaze. Where the shape puts them, a little down and left, or a little up and right. */
	var AVATAR_EYE = {
		round: {
			dx: 0,
			dy: 0
		},
		tall: {
			dx: -1.6,
			dy: 1.4
		},
		wide: {
			dx: .9,
			dy: -.8
		}
	};
	/**
	* Two bodies are too narrow where their eyes sit for the usual up-and-right gaze to stay inside at
	* small sizes: the Bean looks less far, and the Arch, whose eyes are already at the top, looks right
	* and down instead.
	*/
	var AVATAR_EYE_WIDE = {
		bean: {
			dx: .7,
			dy: -.3
		},
		arch: {
			dx: .8,
			dy: 1.2
		}
	};
	/** The pill eyes: tall, narrow, rounded, near-black, close together. */
	var AVATAR_PILL = {
		w: 2.5,
		h: 6.4,
		gap: 4.9
	};
	/** The eyes lean a touch more than the body does; the upright Block's lean only a little (ACH-D60). */
	var EYE_LEAN = 8;
	var EYE_LEAN_OF = { block: 4 };
	/** Where a look's pair of eyes is centred. */
	function eyeCentre(look) {
		const at = AVATAR_EYE_AT[look.shape];
		const place = (look.eyes === "wide" ? AVATAR_EYE_WIDE[look.shape] : void 0) ?? AVATAR_EYE[look.eyes];
		return {
			x: +(at.x + place.dx).toFixed(2),
			y: +(at.y + place.dy).toFixed(2)
		};
	}
	/** The turn the pair of eyes takes with its body: degrees about the pair's centre. */
	function avatarEyeTurn(look) {
		return {
			deg: AVATAR_TILT[look.shape] + (EYE_LEAN_OF[look.shape] ?? EYE_LEAN),
			...eyeCentre(look)
		};
	}
	// shared/logo.ts
	/** The mask the logo draws: the SuperAgent's Square head. */
	var LOGO_MASK = AVATAR_MASKS.square;
	var n = (v) => String(Math.round(v * 100) / 100);
	/** The mask's dots on the 32 grid: [cx, cy, r], each a full dot four tenths of the pitch across. */
	function logoDots() {
		return LOGO_MASK.flatMap((row, j) => [...row].flatMap((c, i) => c === "#" ? [[
			(i + .5) * PITCH,
			(j + .5) * PITCH,
			.4 * PITCH
		]] : []));
	}
	/** The mask's cells on the 32 grid: [x, y, size], the face's gaps left out. */
	function logoCells() {
		return LOGO_MASK.flatMap((row, j) => [...row].flatMap((c, i) => c === "#" ? [[
			i * PITCH,
			j * PITCH,
			PITCH
		]] : []));
	}
	/** The solid cells as one path, so neighbouring cells join without a seam. */
	function logoSolidPath() {
		return logoCells().map(([x, y, s]) => `M${n(x)} ${n(y)}h${n(s)}v${n(s)}h${n(-s)}z`).join("");
	}
	// web/halftone.ts
	/** How far down the pane the dots reach, as a share of its height; they fade out by the composer. */
	var HALFTONE_REACH = .55;
	var smooth = (v) => v * v * (3 - 2 * v);
	/** How much of the Block shows at `t` seconds, 0..1: none, gathering, held, dissolving, none. */
	function blockGather(t) {
		const p = (t % 24 + 24) % 24 / 24;
		if (p < .25) return 0;
		if (p < .5) return smooth((p - .25) / .25);
		if (p < .66) return 1;
		if (p < .9) return 1 - smooth((p - .66) / .24);
		return 0;
	}
	/** A smooth, slow field in 0..1 from three sine sheets (no noise library). */
	function driftField(x, y, t) {
		return (Math.sin(x * .011 + t * .21) + Math.sin(y * .017 - t * .17) + Math.sin((x + y) * .006 + t * .09) + 3) / 6;
	}
	/**
	* A dot's size, 0..1 of the largest, at (x, y) px in a pane `height` tall: the drift, pulled toward
	* the Block where `inBlock` (0..1, from the Block's mask) as it gathers; nothing below the reach.
	*/
	function dotSize(x, y, t, height, inBlock) {
		const k = 1 - y / (height * HALFTONE_REACH);
		if (k <= 0) return 0;
		const fade = k * k;
		const gather = blockGather(t);
		const drift = driftField(x, y, t) * .75;
		return fade * (drift * (1 - gather) + (inBlock ? .95 * inBlock : drift * .35) * gather);
	}
	// docs/demos/ACH-125/demo.ts
	/** The app's theme colours (web/styles.css): the page, and the text colour the dots are drawn in. */
	var THEME = {
		dark: {
			page: "#171717",
			text: "#ebebeb"
		},
		light: {
			page: "#f7f7f7",
			text: "#2e2e2e"
		}
	};
	/** The mask, as the component builds it: the shape in dot cells at the top right. */
	function buildMask(shape, cols, rows) {
		const mask = new Float32Array(cols * rows);
		const off = new OffscreenCanvas(cols, rows).getContext("2d");
		if (!off) return mask;
		const size = Math.min(rows * .9, cols * .3);
		off.translate(cols * .8 - size / 2, rows * .02);
		off.scale(size / 32, size / 32);
		if (shape === "block") {
			off.fill(new Path2D(AVATAR_PATH[SUPER_LOOK.shape]));
			off.globalCompositeOperation = "destination-out";
			const turn = avatarEyeTurn(SUPER_LOOK);
			off.translate(turn.x, turn.y);
			off.rotate(turn.deg * Math.PI / 180);
			off.translate(-turn.x, -turn.y);
			for (const x of [turn.x - AVATAR_PILL.gap / 2, turn.x + AVATAR_PILL.gap / 2]) {
				off.beginPath();
				off.roundRect(x - AVATAR_PILL.w / 2, turn.y - AVATAR_PILL.h / 2, AVATAR_PILL.w, AVATAR_PILL.h, AVATAR_PILL.w / 2);
				off.fill();
			}
		} else if (shape === "solid") off.fill(new Path2D(logoSolidPath()));
		else {
			const dots = new Path2D();
			for (const [cx, cy, r] of logoDots()) {
				dots.moveTo(cx + r, cy);
				dots.arc(cx, cy, r, 0, Math.PI * 2);
			}
			off.fill(dots);
		}
		const data = off.getImageData(0, 0, cols, rows).data;
		for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4 + 3] / 255;
		return mask;
	}
	/** One Home pane's background on `canvas` (`width` x `height` CSS px): the component's draw at `t`. */
	function paint(canvas, shape, theme, t, width, height) {
		const dpr = 2;
		canvas.width = width * dpr;
		canvas.height = height * dpr;
		canvas.style.width = `${width}px`;
		canvas.style.height = `${height}px`;
		const ctx = canvas.getContext("2d");
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		const cols = Math.ceil(width / 14);
		const rows = Math.ceil(height * HALFTONE_REACH / 14);
		const mask = buildMask(shape, cols, rows);
		ctx.fillStyle = THEME[theme].page;
		ctx.fillRect(0, 0, width, height);
		ctx.fillStyle = THEME[theme].text;
		ctx.globalAlpha = theme === "light" ? .17 : .15;
		const max = 5.04;
		ctx.beginPath();
		for (let gy = 0; gy < rows; gy++) for (let gx = 0; gx < cols; gx++) {
			const x = gx * 14 + 7, y = gy * 14 + 7;
			const r = dotSize(x, y, t, height, mask[gy * cols + gx]) * max;
			if (r < .35) continue;
			ctx.moveTo(x + r, y);
			ctx.arc(x, y, r, 0, Math.PI * 2);
		}
		ctx.fill();
		ctx.globalAlpha = 1;
		return { cells: Math.min(rows * .9, cols * .3) };
	}
	var LOOP = 24;
	var STILL_T = 12;
	// docs/demos/ACH-125/page.ts
	var W = 1040;
	var H = 800;
	var SHAPES = [
		["block", "Today: the Block"],
		["solid", "New: the logo head, solid (proposed)"],
		["dots", "New: the logo head, dots (for comparison)"]
	];
	var THEMES = ["dark", "light"];
	/** A mock Home pane: the background canvas behind the Home heading, as the app lays it out. */
	function pane(shape, theme) {
		const box = document.createElement("div");
		box.className = `pane ${theme}`;
		box.dataset.shape = shape;
		box.dataset.theme = theme;
		box.innerHTML = `<canvas></canvas><div class="home"><h2>What should the team work on?</h2><p>7 agents · 2 working</p></div>`;
		return box;
	}
	var grid = document.getElementById("grid");
	for (const theme of THEMES) {
		const row = document.createElement("section");
		row.className = "row";
		row.innerHTML = `<h3>${theme === "dark" ? "Dark" : "Light"}</h3>`;
		const cols = document.createElement("div");
		cols.className = "cols";
		for (const [shape, label] of SHAPES) {
			const fig = document.createElement("figure");
			fig.appendChild(pane(shape, theme));
			const cap = document.createElement("figcaption");
			cap.textContent = label;
			fig.appendChild(cap);
			cols.appendChild(fig);
		}
		row.appendChild(cols);
		grid.appendChild(row);
	}
	var cells = 0;
	/** Draws every pane at `t` seconds. */
	function frame(t) {
		for (const box of document.querySelectorAll(".pane")) cells = paint(box.querySelector("canvas"), box.dataset.shape, box.dataset.theme, t, W, H).cells;
		document.getElementById("clock").textContent = `t = ${(t % LOOP).toFixed(1)} s of ${LOOP}`;
		document.getElementById("size").textContent = `${cells.toFixed(1)} dot cells (${Math.round(cells * 14)} px) across`;
	}
	var motion = window.matchMedia("(prefers-reduced-motion: reduce)");
	var raf = 0;
	var last = -Infinity;
	var frozen = false;
	var start = performance.now();
	function tick(now) {
		raf = requestAnimationFrame(tick);
		if (frozen || now - last < 1e3 / 15 - 1) return;
		last = now;
		frame((now - start) / 1e3);
	}
	function sync() {
		cancelAnimationFrame(raf);
		if (motion.matches) {
			frame(STILL_T);
			return;
		}
		raf = requestAnimationFrame(tick);
	}
	motion.addEventListener("change", sync);
	sync();
	/** For shots.mjs: stop the loop and draw `t`. */
	window.freeze = (t) => {
		frozen = true;
		cancelAnimationFrame(raf);
		frame(t);
	};
})();
