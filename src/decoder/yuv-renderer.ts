import type {DecodedFrame} from './messages';

const VERTEX = `#version 300 es
out vec2 uv;
void main() {
	vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
	uv = vec2(p.x + 1.0, 1.0 - p.y) * 0.5;
	gl_Position = vec4(p, 0.0, 1.0);
}`;

// Integer textures take 8 and 10-bit planes as they are, without conversion in JS.
const FRAGMENT = `#version 300 es
precision highp float;
precision highp usampler2D;
uniform usampler2D planes[3];
uniform float maxValue;
uniform vec2 offset;
uniform vec2 scale;
uniform vec4 matrix;
in vec2 uv;
out vec4 color;
float at(usampler2D plane) {
	ivec2 size = textureSize(plane, 0);
	return float(texelFetch(plane, min(ivec2(uv * vec2(size)), size - 1), 0).r) / maxValue;
}
void main() {
	float y = (at(planes[0]) - offset.x) * scale.x;
	float u = (at(planes[1]) - offset.y) * scale.y;
	float v = (at(planes[2]) - offset.y) * scale.y;
	color = vec4(y + matrix.x * v, y - matrix.y * u - matrix.z * v, y + matrix.w * u, 1.0);
}`;

const BT601 = [1.402, 0.344136, 0.714136, 1.772];
const BT709 = [1.5748, 0.187324, 0.468124, 1.8556];

/** Draws YUV pictures on a canvas; color conversion runs on the GPU. */
export class YuvRenderer {
	private readonly gl: WebGL2RenderingContext;
	private readonly uniforms: Record<string, WebGLUniformLocation | null> = {};
	private readonly textures: WebGLTexture[] = [];
	private layout = '';
	private last: DecodedFrame | null = null;

	constructor(private readonly canvas: HTMLCanvasElement) {
		const gl = canvas.getContext('webgl2', {alpha: false, antialias: false, depth: false});
		if (!gl) throw new Error('WebGL2 is not available');
		this.gl = gl;
		this.setup();
		canvas.addEventListener('webglcontextlost', event => event.preventDefault());
		canvas.addEventListener('webglcontextrestored', () => {
			this.setup();
			this.redraw();
		});
	}

	private setup(): void {
		const {gl} = this;
		const program = gl.createProgram()!;
		for (const [type, source] of [
			[gl.VERTEX_SHADER, VERTEX],
			[gl.FRAGMENT_SHADER, FRAGMENT],
		] as const) {
			const shader = gl.createShader(type)!;
			gl.shaderSource(shader, source);
			gl.compileShader(shader);
			gl.attachShader(program, shader);
		}
		gl.linkProgram(program);
		if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
			throw new Error(`WebGL program: ${gl.getProgramInfoLog(program)}`);
		}
		gl.useProgram(program);
		for (const name of ['maxValue', 'offset', 'scale', 'matrix']) {
			this.uniforms[name] = gl.getUniformLocation(program, name);
		}
		gl.uniform1iv(gl.getUniformLocation(program, 'planes'), [0, 1, 2]);
		gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
		this.textures.length = 0;
		this.layout = '';
	}

	/** (Re)creates textures when the picture format changes. */
	private allocate(frame: DecodedFrame, internalFormat: number): void {
		const {gl} = this;
		this.textures.forEach(texture => gl.deleteTexture(texture));
		this.textures.length = 0;
		for (let i = 0; i < 3; i++) {
			const texture = gl.createTexture()!;
			this.textures.push(texture);
			gl.activeTexture(gl.TEXTURE0 + i);
			gl.bindTexture(gl.TEXTURE_2D, texture);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
			gl.texStorage2D(
				gl.TEXTURE_2D,
				1,
				internalFormat,
				i ? frame.chromaWidth : frame.width,
				i ? frame.chromaHeight : frame.height,
			);
		}
	}

	draw(frame: DecodedFrame): void {
		const {gl, canvas, uniforms} = this;
		this.last = frame;
		if (gl.isContextLost()) return;
		const {width, height, chromaWidth, chromaHeight} = frame;
		const wide = frame.y instanceof Uint16Array;

		const fullRange = frame.fullRange === true;
		const layout = [width, height, chromaWidth, chromaHeight, wide, frame.bitDepth, fullRange].join();
		if (layout !== this.layout) {
			this.layout = layout;
			if (canvas.width !== width || canvas.height !== height) {
				canvas.width = width;
				canvas.height = height;
			}
			gl.viewport(0, 0, width, height);
			this.allocate(frame, wide ? gl.R16UI : gl.R8UI);
			gl.uniform1f(uniforms.maxValue, 2 ** frame.bitDepth - 1);
			// Limited range values are scaled from 8-bit levels: 16..235 and 16..240.
			const unit = 2 ** (frame.bitDepth - 8) / (2 ** frame.bitDepth - 1);
			gl.uniform2f(uniforms.offset, fullRange ? 0 : 16 * unit, 128 * unit);
			gl.uniform2f(uniforms.scale, fullRange ? 1 : 1 / (219 * unit), fullRange ? 1 : 1 / (224 * unit));
			gl.uniform4fv(uniforms.matrix, height >= 720 ? BT709 : BT601);
		}

		[frame.y, frame.u, frame.v].forEach((plane, i) => {
			gl.activeTexture(gl.TEXTURE0 + i);
			gl.texSubImage2D(
				gl.TEXTURE_2D,
				0,
				0,
				0,
				i ? chromaWidth : width,
				i ? chromaHeight : height,
				gl.RED_INTEGER,
				wide ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE,
				plane,
			);
		});
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	}

	/** The drawing buffer is cleared after compositing; call before reading pixels. */
	redraw(): void {
		if (this.last) this.draw(this.last);
	}

	destroy(): void {
		this.last = null;
		this.gl.getExtension('WEBGL_lose_context')?.loseContext();
	}
}
