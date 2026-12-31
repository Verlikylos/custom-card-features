import { css, CSSResult, html, PropertyValues } from 'lit';
import { customElement, query, state } from 'lit/decorators.js';
import { classMap } from 'lit/directives/class-map.js';

import {
	DRAG_HAPTICS_INTERVAL,
	RANGE_MAX,
	RANGE_MIN,
	SCRUB_LABELS,
	SCRUB_TIERS,
	STEP,
} from '../models/constants';
import { HapticType } from '../models/interfaces/HomeAssistant';
import {
	SliderThumbType,
	SliderThumbTypes,
} from '../models/interfaces/IConfig';
import { getDefaultStep } from '../utils/autofill';
import { buildStyles } from '../utils/styles';
import { BaseCustomFeature } from './base-custom-feature';

@customElement('custom-feature-slider')
export class CustomFeatureSlider extends BaseCustomFeature {
	@state() sliderOn: boolean = true;
	@state() width: number = this.clientWidth;
	resizeObserver: ResizeObserver = new ResizeObserver(() => {
		this.width = this.clientWidth;
	});

	@state() thumbOffset: number = 0;
	@query('.thumb') thumb!: HTMLElement;
	@query('.icon-label') iconLabel!: HTMLElement;

	@query('input') slider!: HTMLInputElement;
	range: [number, number] = [RANGE_MIN, RANGE_MAX];
	step: number = STEP;
	thumbType: SliderThumbType = 'default';
	ticks: boolean = false;

	pressedTimeout?: ReturnType<typeof setTimeout>;
	dragHapticBucket?: number;
	dragLocked: boolean = false;
	pointerLost: boolean = false;
	dragLastX?: number;
	dragFloat?: number;
	scrubLevel?: number;
	liveSentAt?: number;
	liveSentValue?: unknown;
	liveTimer?: ReturnType<typeof setTimeout>;
	dragHapticMajorBucket?: number;
	dragHapticStrongBucket?: number;

	set _value(value: string | number | boolean | undefined) {
		value = Number(value);
		if (isNaN(value)) {
			value = this.range[0];
		}
		value = Math.max(Math.min(value, this.range[1]), this.range[0]);
		if (isNaN(value)) {
			value = this.range[0];
		}
		if (this.precision) {
			value = Number(value.toFixed(this.precision));
		} else {
			value = Math.trunc(value as number);
		}
		this.value = value;
	}

	onInput(_e: InputEvent) {
		if (!this.swiping && !this.dragLocked) {
			clearTimeout(this.getValueFromHassTimer);
			this.getValueFromHass = false;
			this._value = this.slider.value;
			this.sliderOn = true;
			this.dragHaptic();
		}
	}

	// Ticks every drag_haptics_interval units while dragging, independent of `haptics`.
	// Optional drag_haptics_major_interval (light) and drag_haptics_strong_interval
	// (medium) tick harder at their multiples; the strongest crossed tier wins.
	dragHaptic() {
		if (
			String(this.renderTemplate(this.config.drag_haptics ?? 'false')) != 'true'
		) {
			return;
		}
		const interval =
			Number(
				this.renderTemplate(
					(this.config.drag_haptics_interval ??
						DRAG_HAPTICS_INTERVAL) as unknown as string,
				),
			) || DRAG_HAPTICS_INTERVAL;
		const major = Number(
			this.renderTemplate(
				(this.config.drag_haptics_major_interval ?? 0) as unknown as string,
			),
		);
		const strong = Number(
			this.renderTemplate(
				(this.config.drag_haptics_strong_interval ?? 0) as unknown as string,
			),
		);
		const offset = (this.value as number) - this.range[0];
		const bucket = Math.floor(offset / interval);
		const majorBucket = major > 0 ? Math.floor(offset / major) : undefined;
		const strongBucket = strong > 0 ? Math.floor(offset / strong) : undefined;

		let haptic: HapticType | undefined;
		if (this.dragHapticBucket != undefined) {
			if (strongBucket != this.dragHapticStrongBucket) {
				haptic = 'medium';
			} else if (majorBucket != this.dragHapticMajorBucket) {
				haptic = 'light';
			} else if (bucket != this.dragHapticBucket) {
				haptic = 'selection';
			}
		}
		if (haptic) {
			this.fireDragHaptic(haptic);
		}
		this.dragHapticBucket = bucket;
		this.dragHapticMajorBucket = majorBucket;
		this.dragHapticStrongBucket = strongBucket;
	}

	valueFromX(clientX: number) {
		const rect = this.slider.getBoundingClientRect();
		let value = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
		if (this.rtl) {
			value = 1 - value;
		}
		return value * (this.range[1] - this.range[0]) + this.range[0];
	}

	valueFromPointer(e: PointerEvent) {
		return this.valueFromX(e.clientX);
	}

	// Precision scrubbing: the further the finger moves above or below the
	// slider, the less the value changes per pixel of horizontal movement.
	scrubFactor(clientY: number) {
		const rect = this.slider.getBoundingClientRect();
		const distance = Math.max(rect.top - clientY, clientY - rect.bottom, 0);
		if (
			String(this.renderTemplate(this.config.precision_scrub ?? 'false')) !=
			'true'
		) {
			return 1;
		}
		for (const [limit, factor] of SCRUB_TIERS) {
			if (distance < limit) {
				return factor;
			}
		}
		return SCRUB_TIERS[SCRUB_TIERS.length - 1][1];
	}

	// A locked drag tracks relative movement so slower tiers never jump the
	// value back to the finger's absolute position.
	dragTo(clientX: number, clientY: number) {
		const rect = this.slider.getBoundingClientRect();
		const factor = this.scrubFactor(clientY);
		if (factor != this.scrubLevel) {
			if (this.scrubLevel != undefined) {
				this.fireDragHaptic('light');
			}
			this.scrubLevel = factor;
			this.style.setProperty(
				'--scrub-label',
				factor < 1 ? `'${SCRUB_LABELS[factor] ?? ''}'` : "''",
			);
		}
		const delta =
			((clientX - (this.dragLastX ?? clientX)) / rect.width) *
			(this.range[1] - this.range[0]) *
			factor *
			(this.rtl ? -1 : 1);
		this.dragLastX = clientX;
		this.dragFloat = Math.min(
			Math.max((this.dragFloat ?? Number(this.value)) + delta, this.range[0]),
			this.range[1],
		);
		this._value = this.dragFloat;
		this.dragHaptic();
		this.liveAction();
	}

	// Optional drag_action_interval (ms): run the tap action while dragging,
	// throttled, so the device follows the slider before release.
	liveAction() {
		const interval = Number(
			this.renderTemplate(
				(this.config.drag_action_interval ?? 0) as unknown as string,
			),
		);
		if (!(interval > 0) || this.value == this.liveSentValue) {
			return;
		}
		const now = Date.now();
		if (now - (this.liveSentAt ?? 0) < interval) {
			clearTimeout(this.liveTimer);
			this.liveTimer = setTimeout(
				() => this.liveAction(),
				interval - (now - (this.liveSentAt ?? 0)),
			);
			return;
		}
		this.liveSentAt = now;
		this.liveSentValue = this.value;
		this.sendAction('tap_action');
	}

	lockDrag(clientX: number) {
		this.dragLocked = true;
		clearTimeout(this.getValueFromHassTimer);
		this.getValueFromHass = false;
		this.dragLastX = clientX;
		this.dragFloat = Number(this.value);
		this.liveSentValue = undefined;
	}

	resetDrag() {
		this.dragLocked = false;
		this.pointerLost = false;
		this.dragLastX = undefined;
		this.dragFloat = undefined;
		this.scrubLevel = undefined;
		clearTimeout(this.liveTimer);
		this.style.setProperty('--scrub-label', "''");
		this.dragHapticBucket = undefined;
		this.dragHapticMajorBucket = undefined;
		this.dragHapticStrongBucket = undefined;
	}

	async finishDrag() {
		clearTimeout(this.pressedTimeout);
		this.pressed = false;
		const value = this.value;
		this.resetDrag();
		this._value = value;
		this.fireHapticEvent('light');
		await this.sendAction('tap_action');
		this.endAction();
		this.resetGetValueFromHass();
	}

	fireDragHaptic(haptic: HapticType) {
		const event = new Event('haptic', { bubbles: true, composed: true });
		event.detail = haptic;
		window.dispatchEvent(event);
	}

	// Once a drag is clearly horizontal it is ours until the finger lifts:
	// block page scroll, and if the browser still steals the pointer stream,
	// keep following the finger through touch events.
	onTouchMove(e: TouchEvent) {
		if (!this.dragLocked) {
			return;
		}
		if (e.cancelable) {
			e.preventDefault();
		}
		if (this.pointerLost && e.touches.length) {
			this.dragTo(e.touches[0].clientX, e.touches[0].clientY);
		}
	}

	onTouchEnd(_e: TouchEvent) {
		if (this.dragLocked && this.pointerLost) {
			this.finishDrag();
		}
	}

	onPointerCancel(e: PointerEvent) {
		if (this.dragLocked) {
			this.pointerLost = true;
			return;
		}
		super.onPointerCancel(e);
	}

	onPointerLeave(e: PointerEvent) {
		if (!this.dragLocked) {
			super.onPointerLeave(e);
		}
	}

	onPointerDown(e: PointerEvent) {
		super.onPointerDown(e);
		this.resetDrag();
		try {
			this.slider.setPointerCapture?.(e.pointerId);
		} catch {
			// Pointer no longer active; capture is best effort
		}

		// Delay pressed state to fix initial slider thumb transition
		this.pressed = false;
		this.pressedTimeout = setTimeout(() => (this.pressed = true), 150);

		if (!this.swiping) {
			clearTimeout(this.getValueFromHassTimer);
			this.getValueFromHass = false;
			this.sliderOn = true;

			// iOS tap fix
			this._value = this.valueFromPointer(e);
			this.dragHaptic();
		}
	}

	async onPointerUp(e: PointerEvent) {
		if (this.dragLocked) {
			super.onPointerUp(e);
			await this.finishDrag();
			return;
		}
		clearTimeout(this.pressedTimeout);
		this.resetDrag();
		super.onPointerUp(e);

		if (!this.swiping && this.initialX && this.initialY) {
			this._value = this.slider.value;
			this.fireHapticEvent('light');
			await this.sendAction('tap_action');
		} else {
			this.getValueFromHass = true;
			this.setValue();
			this.setSliderState();
		}

		this.endAction();
		this.resetGetValueFromHass();
	}

	onPointerMove(e: PointerEvent) {
		super.onPointerMove(e);

		if (this.currentX && this.currentY && e.isPrimary) {
			const dx = Math.abs((this.currentX ?? 0) - (this.initialX ?? 0));
			const dy = Math.abs((this.currentY ?? 0) - (this.initialY ?? 0));
			if (!this.dragLocked && !this.swiping && dx > 4 && dx >= dy) {
				this.lockDrag(e.clientX);
			}

			// Only consider significant enough movement
			const sensitivity = 40;
			if (this.dragLocked) {
				this.dragTo(e.clientX, e.clientY);
			} else if (dx < dy - sensitivity) {
				this.swiping = true;
				this.getValueFromHass = true;
				this.setValue();
				this.setSliderState();
			} else {
				this._value = this.slider.value;
				this.dragHaptic();
			}
		}
	}

	setValue() {
		super.setValue();
		if (this.getValueFromHass) {
			this._value = this.value;
		}
	}

	setThumbOffset() {
		const thumbWidth = this.thumb?.clientWidth ?? 12;
		const maxOffset = (this.width - thumbWidth) / 2;
		this.thumbOffset = Math.min(
			Math.max(
				Math.round(
					((this.width - thumbWidth) / (this.range[1] - this.range[0])) *
						(((this.value as number) ?? this.range[0]) -
							(this.range[0] + this.range[1]) / 2),
				),
				-1 * maxOffset,
			),
			maxOffset,
		);

		this.style.setProperty(
			'--thumb-offset',
			`${(this.rtl ? -1 : 1) * this.thumbOffset}px`,
		);
	}

	setSliderState() {
		this.sliderOn =
			!(
				this.value == undefined ||
				['off', 'idle', null, undefined].includes(
					this.hass.states[this.entityId as string]?.state,
				)
			) || ((this.value as number) ?? this.range[0]) > this.range[0];
	}

	buildTicks() {
		if (this.ticks) {
			const values = [];
			for (let i = this.range[0]; i <= this.range[1]; i += this.step) {
				values.push(i);
			}
			return html`<div class="ticks">
				${values.map(
					(i) =>
						html`<div
							class="tick ${
								i > parseFloat(this.value as string) ? 'in' : ''
							}active"
							value="${i}"
						></div>`,
				)}
			</div>`;
		}
		return '';
	}

	buildMD3Thumb() {
		return this.thumbType == 'md3-slider'
			? html`<div class="md3-thumb" part="md3-thumb"></div>`
			: '';
	}

	buildTooltip() {
		return html`<div class="tooltip" part="tooltip"></div>`;
	}

	buildThumb() {
		return html`<div class="thumb" part="thumb">
			<div class="active" part="active"></div>
		</div>`;
	}

	buildSlider() {
		return html`
			<input
				type="range"
				part="range"
				tabindex="-1"
				min="${this.range[0]}"
				max="${this.range[1]}"
				step=${this.step}
				value="${this.range[0]}"
				.value="${this.value as string}"
				@input=${this.onInput}
				@pointerdown=${this.onPointerDown}
				@pointerup=${this.onPointerUp}
				@pointermove=${this.onPointerMove}
				@pointercancel=${this.onPointerCancel}
				@pointerleave=${this.onPointerLeave}
				@touchmove=${{
					handleEvent: (e: TouchEvent) => this.onTouchMove(e),
					passive: false,
				}}
				@touchend=${this.onTouchEnd}
				@touchcancel=${this.onTouchEnd}
				@contextmenu=${this.onContextMenu}
			/>
		`;
	}

	render() {
		return html`
			<div
				class="container ${classMap({
					off: !this.sliderOn,
					[this.thumbType]: true,
				})}"
				part="container"
			>
				${this.buildBackground()}${this.buildSlider()}
				${this.buildThumb()}${this.buildTicks()}
				<div class="icon-label">
					${this.buildIcon(this.icon)} ${this.buildLabel(this.label)}
				</div>
				${
					this.thumbType == 'default'
						? html`<div class="icon-label on-fill" aria-hidden="true">
								${this.buildIcon(this.icon)} ${this.buildLabel(this.label)}
							</div>`
						: ''
				}
			</div>
			${this.buildTooltip()}${this.buildMD3Thumb()} ${buildStyles(this.styles)}
		`;
	}

	willUpdate() {
		this.setSliderState();
		this.setThumbOffset();
	}

	shouldUpdate(changedProperties: PropertyValues): boolean {
		let rangeChanged = false;
		if (
			changedProperties.has('hass') ||
			changedProperties.has('stateObj') ||
			changedProperties.has('value') ||
			changedProperties.size == 0
		) {
			const min =
				parseFloat(
					this.renderTemplate(
						this.config.range?.[0] as unknown as string,
					) as string,
				) || RANGE_MIN;

			const max =
				parseFloat(
					this.renderTemplate(
						this.config.range?.[1] as unknown as string,
					) as string,
				) || RANGE_MAX;

			let step = Number(
				this.renderTemplate(this.config.step as unknown as string),
			);
			if (!step || isNaN(step) || step <= 0) {
				step = getDefaultStep(min, max);
			}

			const splitStep = String(step).split('.');
			let precision = 0;
			if (splitStep.length > 1) {
				precision = splitStep[1].length;
			}

			let thumbType = this.renderTemplate(
				this.config.thumb as string,
			) as SliderThumbType;
			thumbType = SliderThumbTypes.includes(thumbType) ? thumbType : 'default';

			const ticks =
				String(this.renderTemplate(this.config.ticks ?? 'false')) == 'true';

			rangeChanged =
				min != this.range[0] ||
				max != this.range[1] ||
				step != this.step ||
				precision != this.precision ||
				thumbType != this.thumbType ||
				ticks != this.ticks;

			if (rangeChanged) {
				this.range = [min, max];
				this.step = step;
				this.precision = precision;
				this.thumbType = thumbType;
				this.ticks = ticks;
			}
		}

		const should = super.shouldUpdate(changedProperties);
		return (
			should ||
			rangeChanged ||
			changedProperties.has('thumbOffset') ||
			changedProperties.has('sliderOn') ||
			changedProperties.has('width')
		);
	}

	firstUpdated(changedProperties: PropertyValues) {
		super.firstUpdated(changedProperties);

		setTimeout(() => this.setAttribute('ready', ''), 250);

		if (this.firefox && this.thumbType == 'md3-slider') {
			// Firefox md3 slider transition fix
			this.style.setProperty(
				'--thumb-transition',
				'var(--md-sys-motion-expressive-spatial-default)',
			);
		}
	}

	updated(changedProperties: PropertyValues) {
		super.updated(changedProperties);

		this.style.setProperty(
			'--tooltip-label',
			`'${this.renderTemplate('{{ value }}{{ unit }}')}'`,
		);

		// Set readonly if action is none
		if (
			this.renderTemplate(this.config.tap_action?.action as string) == 'none'
		) {
			this.setAttribute('readonly', '');
		} else {
			this.removeAttribute('readonly');
		}

		// md3-slider icon and label colors
		if (this.thumbType == 'md3-slider') {
			const width = this.iconLabel.clientWidth ?? 0;
			if (
				Math.floor(this.width / 2 + this.thumbOffset) >= width ||
				Math.floor(this.width / 2 - this.thumbOffset) <= width
			) {
				this.iconLabel.className = 'icon-label active';
			} else {
				this.iconLabel.className = 'icon-label inactive';
			}
		}
	}

	connectedCallback() {
		super.connectedCallback();
		this.resizeObserver.observe(this);
	}

	disconnectedCallback() {
		super.disconnectedCallback();
		this.resizeObserver.disconnect();
	}

	async onKeyDown(e: KeyboardEvent) {
		const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
		if (keys.includes(e.key)) {
			e.preventDefault();
			this.getValueFromHass = false;
			this._value =
				parseFloat((this.value ?? this.range[0]) as unknown as string) +
				((e.key == 'ArrowLeft') != this.rtl || e.key == 'ArrowDown' ? -1 : 1) *
					this.step;
		}
	}

	async onKeyUp(e: KeyboardEvent) {
		if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
			e.preventDefault();
			await this.sendAction('tap_action');
			this.endAction();
			this.resetGetValueFromHass();
		}
	}

	static get styles() {
		return [
			super.styles as CSSResult,
			css`
				:host {
					overflow: visible;

					--thumb-translate: var(--thumb-offset) 0;
					--thumb-transition:
						translate 180ms ease-in-out, background 180ms ease-in-out;
				}

				.background {
					background: var(
						--background,
						var(--color, var(--feature-color, var(--state-inactive-color)))
					);
				}

				.ticks {
					position: absolute;
					width: calc(100% - var(--thumb-width, 12px));
					height: 100%;
					pointer-events: none;
					display: flex;
					flex-direction: row;
					justify-content: space-between;
					align-items: center;
				}
				.tick {
					height: 4px;
					width: 4px;
					border-radius: 50%;
				}
				.tick.inactive {
					background: var(--primary-color);
				}
				.tick.active {
					background: var(--primary-background-color);
				}

				input {
					position: absolute;
					appearance: none;
					-webkit-appearance: none;
					-moz-appearance: none;
					height: inherit;
					width: inherit;
					background: none;
					overflow: hidden;
					touch-action: pan-y;
					pointer-events: all;
					cursor: pointer;
				}
				input:focus-visible {
					outline: none;
				}

				::-webkit-slider-thumb {
					appearance: none;
					-webkit-appearance: none;
					height: var(--feature-height, 40px);
					width: var(--thumb-width, 12px);
					opacity: 0;
				}
				::-moz-range-thumb {
					appearance: none;
					-moz-appearance: none;
					height: var(--feature-height, 40px);
					width: var(--thumb-width, 12px);
					opacity: 0;
				}

				.thumb {
					height: 100%;
					width: var(--thumb-width, 12px);
					opacity: var(--opacity, 1);
					position: absolute;
					pointer-events: none;
					translate: var(--thumb-translate);
					transition: var(--thumb-transition);
				}
				.thumb .active {
					height: 100%;
					width: 100vw;
					position: absolute;
					inset-inline-end: calc(var(--thumb-width, 12px) / 2);
					background: inherit;
				}
				:host([dir='rtl']) .thumb .active {
					inset-inline-end: unset;
					inset-inline-start: calc(var(--thumb-width, 12px) / 2);
				}

				/* Default Slider */
				.default .thumb {
					border-radius: var(--thumb-border-radius, 8px);
					background: var(--color, var(--feature-color));
				}
				.default .thumb::after {
					content: '';
					position: absolute;
					height: 50%;
					width: 4px;
					top: 0;
					bottom: 0;
					margin: auto;
					inset-inline-end: 6px;
					border-radius: 4px;
					background: #ffffff;
				}
				:host([dir='rtl']) .default .thumb::after {
					inset-inline-end: unset;
					inset-inline-start: 6px;
				}

				/* Flat Slider */
				.flat .thumb {
					background: var(--color, var(--feature-color));
				}

				/* Line Slider */
				.line .thumb {
					border-radius: 8px;
					background: #ffffff;
				}
				.line .thumb::after {
					content: '';
					position: absolute;
					height: 50%;
					width: 4px;
					border-radius: 4px;
					top: 0;
					bottom: 0;
					margin: auto;
					inset-inline-end: 4px;
					background: #c6c6d0;
				}
				.line .thumb .active {
					display: none;
				}

				/* Round Slider */
				.round .thumb {
					aspect-ratio: 1 / 1;
					border-radius: var(--feature-height, 40px);
					background: var(--color, var(--feature-color));
					opacity: var(--opacity, 1);
				}
				.round.container {
					border-radius: var(--feature-height, 40px);

					--thumb-width: var(--feature-height, 40px);
				}

				/* Material Design 3 Slider */
				:host:has(.md3-slider) {
					--thumb-transition:
						translate var(--md-sys-motion-expressive-spatial-default),
						scale var(--md-sys-motion-expressive-spatial-default),
						background 180ms ease-in-out;
				}
				.md3-slider {
					border-radius: max(
						calc(0.25 * var(--feature-height, 40px) + 2px),
						8px
					);

					--mdc-icon-size: clamp(
						24px,
						calc(0.2 * var(--feature-height, 40px) + 12.8px),
						32px
					);
					--on-active-track-color: var(
						--md-sys-color-on-primary,
						var(--ha-sys-color-on-primary)
					);
					--on-inactive-track-color: var(
						--md-sys-color-on-secondary-container,
						var(--ha-sys-color-on-secondary-container)
					);
				}
				.md3-slider .background {
					height: 100%;
					background: var(
						--background,
						var(
							--color,
							var(
								--md-sys-color-secondary-container,
								var(--ha-sys-color-secondary-container)
							)
						)
					);
					opacity: var(--background-opacity, 1);
					translate: calc(var(--thumb-offset) + 50% + 8px) 0;
					transition: var(--thumb-transition);
					border-start-start-radius: 2px;
					border-end-start-radius: 2px;
				}
				.md3-slider .ticks {
					width: calc(100% - 8px);
				}
				.md3-slider .tick.active {
					background: var(--on-active-track-color);
				}
				.md3-slider .tick.inactive {
					background: var(--on-inactive-track-color);
				}
				.md3-thumb {
					background: var(
						--color,
						var(--md-sys-color-primary, var(--ha-sys-color-primary))
					);
					height: max(calc(var(--feature-height) + 12px), 44px);
					width: 4px;
					border-radius: 4px;
					position: absolute;
					translate: var(--thumb-translate);
					transition: var(--thumb-transition);
					pointer-events: none;
				}
				.md3-slider .thumb .active {
					height: 100%;
					background: var(
						--color,
						var(--md-sys-color-primary, var(--ha-sys-color-primary))
					);
					border-start-end-radius: 2px;
					border-end-end-radius: 2px;
					translate: -8px 0;
					transition: var(--thumb-transition);
				}
				:host(:focus-visible) .md3-thumb,
				:host([pressed]) .md3-thumb {
					scale: 0.5 1;
				}
				:host(:focus-visible) .md3-slider .background,
				:host([pressed]) .md3-slider .background {
					translate: calc(var(--thumb-offset) + 50% + 6px) 0;
				}
				:host(:focus-visible) .md3-slider .thumb .active,
				:host([pressed]) .md3-slider .thumb .active {
					translate: -6px 0;
				}
				:host(:focus-visible):has(.md3-slider) {
					box-shadow: none;
				}
				.md3-slider .icon-label {
					flex-direction: row;
					justify-content: flex-start;
					gap: 8px;
					box-sizing: border-box;
					padding: 0 8px;
					transition: var(--thumb-transition);
					width: min-content;
					position: absolute;
					inset-inline-start: 0;
				}
				.md3-slider .label {
					width: min-content;
					font-size: var(--md-font-size);
					line-height: calc(var(--md-font-size) + 8px);

					--md-font-size: clamp(
						14px,
						calc(0.2 * var(--feature-height, 40px) + 4.8px),
						32px
					);
				}
				.md3-slider .icon-label.inactive {
					inset-inline-start: unset;
					translate: calc(50% + var(--thumb-offset)) 0;
				}
				:host([dir='rtl']) .icon-label.inactive {
					translate: calc(-50% + var(--thumb-offset)) 0;
				}
				.md3-slider .icon-label.active .icon {
					color: var(--icon-color, var(--on-active-track-color));
				}
				.md3-slider .icon-label.active .label {
					color: var(--label-color, var(--on-active-track-color));
				}
				.md3-slider .icon-label.inactive .icon {
					color: var(--icon-color, var(--on-inactive-track-color));
				}
				.md3-slider .icon-label.inactive .label {
					color: var(--label-color, var(--on-inactive-track-color));
				}
				.md3-slider ~ .tooltip {
					background: var(
						--md-sys-color-inverse-surface,
						rgb(
							from var(--ha-sys-color-surface) calc(255 - r) calc(255 - g)
								calc(255 - b)
						)
					);
					color: var(
						--md-sys-color-inverse-on-surface,
						rgb(
							from var(--ha-sys-color-on-surface) calc(255 - r) calc(255 - g)
								calc(255 - b)
						)
					);
					padding: 12px 16px;
					border-radius: 24px;
					font-size: var(--md-sys-typescale-label-large-size, 14px);
					font-weight: var(--md-sys-typescale-label-large-weight, 400);
					line-height: var(--md-sys-typescale-label-large-line-height, 20px);
					letter-spacing: var(--md-sys-typescale-label-large-tracking, 0.5px);
					transform: var(
						--tooltip-transform,
						translate(
							var(--thumb-offset),
							calc(-0.5 * var(--feature-height, 40px) - 32px)
						)
					);
				}
				.md3-slider.off {
					--on-active-track-color: var(
						--md-sys-color-inverse-on-surface,
						rgb(
							from var(--ha-sys-color-on-surface) calc(255 - r) calc(255 - g)
								calc(255 - b)
						)
					);
					--on-inactive-track-color: var(
						--md-sys-color-on-surface,
						var(--ha-sys-color-on-surface)
					);
				}
				.md3-slider.off .background {
					background: var(
						--background,
						var(
							--color,
							var(--md-sys-color-on-surface, var(--ha-sys-color-on-surface))
						)
					);
					opacity: 0.12;
				}
				.md3-slider.off .thumb .active {
					background: var(
						--color,
						var(--md-sys-color-on-surface, var(--ha-sys-color-on-surface))
					);
					opacity: 0.38;
				}
				.md3-slider.off ~ .md3-thumb {
					background: var(
						--color,
						var(--md-sys-color-on-surface, var(--ha-sys-color-on-surface))
					);
					opacity: 0.38;
				}

				.tooltip {
					display: var(--tooltip-display, none);
					background: var(--clear-background-color);
					color: var(--primary-text-color);
					position: absolute;
					border-radius: 0.8em;
					padding: 0.2em 0.4em;
					height: 20px;
					width: fit-content;
					pointer-events: none;
					line-height: 20px;
					transform: var(
						--tooltip-transform,
						translate(
							var(--thumb-offset),
							calc(-0.5 * var(--feature-height, 40px) - 0.4em - 10px)
						)
					);
					transition:
						opacity 180ms ease-in-out 0s,
						display 1080ms ease-in-out 0s;
					transition-behavior: allow-discrete;
					opacity: 0;
				}
				.tooltip::after {
					content: var(--tooltip-label, '0');
				}

				.icon-label {
					height: 100%;
					width: 100%;
					display: flex;
					flex-direction: column;
					justify-content: center;
					align-items: center;
					pointer-events: none;
				}

				/* The label redrawn in a deep shade of the fill colour, clipped to
				   the filled part, so it stays legible on either side of the edge. */
				.icon-label.on-fill {
					position: absolute;
					inset: 0;
					--label-color: var(
						--label-on-fill-color,
						color-mix(in srgb, var(--color, var(--feature-color)) 30%, #000)
					);
					--icon-color: var(--label-color);
					color: var(--label-color);
					clip-path: inset(
						0
							calc(
								50% - var(--thumb-offset, 0px) - var(--thumb-width, 12px) / 2
							)
							0 0
					);
					transition: clip-path 180ms ease-in-out;
				}
				:host([dir='rtl']) .icon-label.on-fill {
					clip-path: inset(
						0 0 0
							calc(
								50% + var(--thumb-offset, 0px) - var(--thumb-width, 12px) / 2
							)
					);
				}
				:host([pressed]) .icon-label.on-fill,
				:host(:not([ready])) .icon-label.on-fill {
					transition: none;
				}
				.icon-label .label::after {
					content: var(--scrub-label, '');
					margin-inline-start: 0.4em;
					font-weight: normal;
				}

				input {
					-webkit-tap-highlight-color: transparent;
				}
				@media (prefers-reduced-motion: reduce) {
					.icon-label.on-fill {
						transition: none;
					}
				}

				.off .background {
					background: var(
						--background,
						var(--color, var(--state-inactive-color))
					);
				}
				.off .thumb {
					visibility: hidden;
				}
				.off .label {
					display: none;
				}

				:host([pressed]) {
					--thumb-transition:
						scale var(--md-sys-motion-expressive-spatial-default),
						background 180ms ease-in-out;
				}
				:host(:focus-visible) .tooltip,
				:host([pressed]) .tooltip {
					display: block;
					transition:
						opacity 540ms ease-in-out 0s,
						display 1080ms ease-in-out 0s;
					opacity: 1;
				}

				:host([readonly]) input {
					pointer-events: none;
					cursor: default;
				}

				:host([dir='rtl']) .thumb {
					scale: -1;
				}

				:host(:not([ready])) {
					--thumb-transition: none;
				}
			`,
		];
	}
}
