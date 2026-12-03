import { EmptyPayload, VendorExtend, ServerApi } from 'ograf'
import { JSONRPCServerAndClient } from 'json-rpc-2.0'
import * as RendererAPI from '@ograf-server/shared'
import { RendererInfo, RenderTargetInfo } from '@ograf-server/shared'

/**
 * How long to wait for a Renderer to answer a request before giving up on it.
 * A Renderer that never answers (a suspended tab, a paused browser source, a
 * laptop with its lid closed) must not be able to stall the API.
 */
const RPC_TIMEOUT = 10 * 1000
/** Loading a Graphic fetches its module and runs its load(), so it gets longer. */
const LOAD_TIMEOUT = 60 * 1000
/**
 * When loading, how long to wait for the mirror instances after the primary has
 * finished, so that a play right after the load reaches them too. Mirrors that
 * take longer keep loading in the background.
 */
const MIRROR_LOAD_GRACE = 3 * 1000

export class RendererManagerNS {
	private rendererInstances = new Set<RendererInstance>()
	private rendererRegistrations = new Map<string, RendererRegistration>()

	constructor(
		public readonly namespaceId: string,
		private onActivity?: () => void
	) {}

	public touchAccount(): void {
		this.onActivity?.()
	}

	public addRenderer(jsonRpcConnection: JSONRPCServerAndClient<void, void>): RendererInstance {
		this.touchAccount()
		// const id = RendererInstance.ID()
		const rendererInstance = new RendererInstance(this, jsonRpcConnection)
		this.rendererInstances.add(rendererInstance)

		return rendererInstance
	}

	public closeRenderer(rendererInstance: RendererInstance): void {
		this.rendererInstances.delete(rendererInstance)

		for (const reg of this.rendererRegistrations.values()) {
			reg.removeInstance(rendererInstance)
		}
	}
	public registerRenderer(rendererInstance: RendererInstance, id: string): void {
		let existing: RendererRegistration | undefined = this.rendererRegistrations.get(id)
		if (!existing) {
			existing = new RendererRegistration(this, rendererInstance)
			this.rendererRegistrations.set(id, existing)
		} else {
			existing.addInstance(rendererInstance)
		}
	}
	public unregisterRenderer(registration: RendererRegistration): void {
		for (const [id, reg] of this.rendererRegistrations.entries()) {
			if (reg === registration) {
				this.rendererRegistrations.delete(id)
				break
			}
		}
	}

	/** A ServerAPI Method */
	async listRenderers(): Promise<ServerApi.components['schemas']['RendererInfo'][]> {
		const renderers: ServerApi.components['schemas']['RendererInfo'][] = []
		for (const registration of this.rendererRegistrations.values()) {
			if (!registration.info) continue
			renderers.push(registration.info)
		}
		return renderers
	}
	/** A ServerAPI Method */
	async getRendererRegistration(id: string): Promise<RendererRegistration | undefined> {
		return this.rendererRegistrations.get(id)
	}
}

type LoadGraphicPayload = Parameters<RendererAPI.MethodsOnRenderer['loadGraphic']>[0]

/**
 * What the server knows about the graphic on one renderTarget, so that an
 * instance joining later can be given the same graphic, data and step.
 */
interface LayerRecord {
	/** The load, as the controller sent it. */
	payload: LoadGraphicPayload
	/**
	 * The graphicInstanceId the API gave to the controllers. It stays valid whichever
	 * instance is primary: every instance maps it to its own id (GraphicInstanceIdTracker).
	 */
	graphicInstanceId: string
	/**
	 * The accepted updates before the newest one, shallow-merged into one: each field
	 * keeps the value of the newest update that set it (by seq, whatever order the
	 * answers came back in). Its size is bounded by the number of fields, not of updates.
	 */
	olderUpdates: Map<string, { value: unknown; seq: number }>
	/**
	 * The newest accepted update. It is replayed on its own, after olderUpdates, so
	 * that graphics that replace their data on update (rather than merge it) end up
	 * right too.
	 */
	lastUpdate: { data: unknown; seq: number } | undefined
	/** The step the graphic is on, or undefined when it is not on air. */
	currentStep: number | undefined
	/** When the last recorded play or stop was sent, so that a late answer can't overwrite a newer one. */
	stepSeq: number
}

/**
 * Represents a group of connected Renderer instances (that share the same ID).
 *
 * The first instance is the primary: the API reports its state and returns its
 * results. The rest mirror it: every command is forwarded to them too. Every
 * instance, the primary included, maps the graphicInstanceId the controllers know
 * to its own (see GraphicInstanceIdTracker), so the ids stay valid when another
 * instance becomes primary. An instance that connects (or re-connects) after a
 * graphic was loaded is brought up to date by syncInstance().
 */
class RendererRegistration {
	private rendererInstances: RendererInstance[] = []
	/** One record per renderTarget, keyed by JSON.stringify(renderTarget). */
	private lastLoads = new Map<string, LayerRecord>()
	/** Counts the graphic actions (play, stop, update, custom), in the order they are sent to the instances. */
	private commandSeq = 0

	constructor(
		private manager: RendererManagerNS,
		initialRendererInstance: RendererInstance
	) {
		this.rendererInstances.push(initialRendererInstance)
	}
	addInstance(rendererInstance: RendererInstance) {
		this.rendererInstances.push(rendererInstance)
		this.syncInstance(rendererInstance).catch((err) => {
			console.error(`Error syncing a joining Renderer instance: ${err instanceof Error ? err.message : err}`)
		})
	}
	removeInstance(rendererInstance: RendererInstance) {
		const index = this.rendererInstances.indexOf(rendererInstance)
		if (index !== -1) this.rendererInstances.splice(index, 1)

		if (this.rendererInstances.length === 0) {
			this.manager.unregisterRenderer(this)
		}
	}
	get firstInstance(): RendererInstance {
		return this.rendererInstances[0]
	}
	get restInstances(): RendererInstance[] {
		return this.rendererInstances.slice(1)
	}
	get info(): RendererInfo | undefined {
		const primary = this.firstInstance
		if (!primary.info) return undefined
		return {
			...primary.info,
			renderTargets: primary.info.renderTargets?.map((target) => this.toControllerIds(primary, target)),
		}
	}
	/** Reports an instance's own graphicInstanceIds as the ids the controllers know. */
	private toControllerIds(instance: RendererInstance, target: RenderTargetInfo): RenderTargetInfo {
		return {
			...target,
			graphicInstances: target.graphicInstances?.map((graphicInstance) => ({
				...graphicInstance,
				graphicInstanceId:
					instance.graphicsInstanceIdTracker.getPrimaryId(target.renderTarget, graphicInstance.graphicInstanceId) ??
					graphicInstance.graphicInstanceId,
			})),
		}
	}
	/**
	 * Refreshes the primary's info (what the API reports). The mirrors are
	 * refreshed in the background: a stalled mirror must not stall the API.
	 */
	async updateInfo(): Promise<void> {
		for (const instance of this.restInstances) {
			instance.updateInfo().catch(() => {})
		}
		await this.firstInstance.updateInfo()
	}

	/**
	 * Brings an instance that joined late (or re-connected) in line with the
	 * server's records, one renderTarget at a time (see syncTarget). Graphics the
	 * server has no record of are mapped as they are (see mapUnrecordedGraphics).
	 *
	 * The records, not the primary, are the source: the primary may have just
	 * changed (the old one re-connecting is the usual case), and its own ids are
	 * not the ones the controllers know.
	 */
	private async syncInstance(instance: RendererInstance): Promise<void> {
		for (const [targetKey, record] of [...this.lastLoads]) {
			try {
				await this.syncTarget(instance, targetKey, record)
			} catch (err) {
				// One failing target (a graphic gone from the store, a graphic that throws) must not stop the others
				console.error(
					`Error syncing ${targetKey} on a joining Renderer instance: ${err instanceof Error ? err.message : err}`
				)
			}
			if (!this.rendererInstances.includes(instance)) return // disconnected meanwhile
		}
		await this.mapUnrecordedGraphics(instance)
	}

	/**
	 * Syncs one renderTarget: a graphic the instance lacks is loaded, one it kept
	 * across a re-connect is mapped and given the load data again (it may have
	 * missed a re-load). In both cases the older updates come merged into the load
	 * data, and the newest update follows on its own. Then the graphic is put at the
	 * recorded step: played to it, or stopped.
	 *
	 * It stops if the record is replaced or cleared meanwhile: the instance gets
	 * that load or clear itself.
	 */
	private async syncTarget(instance: RendererInstance, targetKey: string, record: LayerRecord): Promise<void> {
		const renderTarget = record.payload.renderTarget
		const stillCurrent = () => this.lastLoads.get(targetKey) === record && this.rendererInstances.includes(instance)
		const own = this.findKeptGraphic(instance, targetKey, record.payload.graphicId)

		let data = record.payload.params.data
		if (record.olderUpdates.size > 0) {
			const older = Object.fromEntries([...record.olderUpdates].map(([key, field]) => [key, field.value]))
			data = isPlainObject(data) ? { ...data, ...older } : older
		}

		let ownInstanceId: string
		if (own) {
			ownInstanceId = own.graphicInstanceId
		} else {
			const result = await instance.api.loadGraphic({ ...record.payload, params: { ...record.payload.params, data } })
			ownInstanceId = result.graphicInstanceId
			if (!stillCurrent()) return
		}
		instance.graphicsInstanceIdTracker.addGraphicsId(renderTarget, record.graphicInstanceId, ownInstanceId)

		if (own && data !== undefined) {
			await instance.api.invokeGraphicUpdateAction({
				renderTarget,
				graphicInstanceId: ownInstanceId,
				params: { data, skipAnimation: true },
			})
			if (!stillCurrent()) return
		}
		// The newest update last and on its own, for graphics that replace their data on update:
		if (record.lastUpdate) {
			await instance.api.invokeGraphicUpdateAction({
				renderTarget,
				graphicInstanceId: ownInstanceId,
				params: { data: record.lastUpdate.data, skipAnimation: true },
			})
			if (!stillCurrent()) return
		}

		if (record.currentStep !== undefined) {
			await instance.api.invokeGraphicPlayAction({
				renderTarget,
				graphicInstanceId: ownInstanceId,
				params: { goto: record.currentStep, skipAnimation: true },
			})
		} else if (own) {
			// It kept its graphic, and may have missed a stop:
			await instance.api.invokeGraphicStopAction({
				renderTarget,
				graphicInstanceId: ownInstanceId,
				params: { skipAnimation: true },
			})
		}
	}

	/**
	 * For graphics the server has no record of (after a server restart, every page
	 * re-connects with its graphics kept): maps the ones this instance kept to the
	 * primary's, so that it follows the commands for them.
	 */
	private async mapUnrecordedGraphics(instance: RendererInstance): Promise<void> {
		const primary = this.firstInstance
		if (primary === instance) return
		try {
			await primary.updateInfo()
		} catch (_err) {
			// Use the last known info
		}
		for (const target of primary.info?.renderTargets ?? []) {
			const targetKey = JSON.stringify(target.renderTarget)
			if (this.lastLoads.has(targetKey)) continue
			for (const graphicInstance of target.graphicInstances ?? []) {
				const own = this.findKeptGraphic(instance, targetKey, graphicInstance.graphic.id)
				if (!own) continue
				const controllerId =
					primary.graphicsInstanceIdTracker.getPrimaryId(target.renderTarget, graphicInstance.graphicInstanceId) ??
					graphicInstance.graphicInstanceId
				instance.graphicsInstanceIdTracker.addGraphicsId(target.renderTarget, controllerId, own.graphicInstanceId)
			}
		}
	}

	/** A graphic the instance reported having (when it registered) on a renderTarget. */
	private findKeptGraphic(instance: RendererInstance, targetKey: string, graphicId: string) {
		return (instance.info?.renderTargets ?? [])
			.find((t) => JSON.stringify(t.renderTarget) === targetKey)
			?.graphicInstances?.find((g) => g.graphic.id === graphicId)
	}

	private async forwardCommand(command: keyof RendererAPI.MethodsOnRenderer, payload: any): Promise<any> {
		let firstPromise: Promise<any> | null = null
		for (const instance of this.rendererInstances) {
			const p = instance.api[command](payload)
			if (!firstPromise)
				firstPromise = p // only care about the response of the first instance
			else p.catch(() => {}) // ignore subsequent errors
		}

		return firstPromise
	}

	public api: RendererAPI.MethodsOnRenderer = {
		getInfo: async (payload) => this.firstInstance.api.getInfo(payload),
		getTargetStatus: async (payload) => {
			const primary = this.firstInstance
			const status = await primary.api.getTargetStatus(payload)
			return { ...status, renderTargetInfo: this.toControllerIds(primary, status.renderTargetInfo) }
		},
		invokeRendererAction: async (payload) => this.forwardCommand('invokeRendererAction', payload),
		loadGraphic: async (payload) => {
			const primary = this.firstInstance
			const pFirst = primary.api.loadGraphic(payload)

			// The mirrors load concurrently. Their ids are tracked once both they
			// and the primary have finished; a failing mirror is logged, not fatal.
			const pMirrors = this.restInstances.map(async (instance) => {
				const pMine = instance.api.loadGraphic(payload)
				const [first, mine] = await Promise.all([pFirst, pMine])
				instance.graphicsInstanceIdTracker.addGraphicsId(
					payload.renderTarget,
					first.graphicInstanceId,
					mine.graphicInstanceId
				)
			})
			for (const p of pMirrors) {
				p.catch((err) => console.error('A mirror Renderer failed to load the graphic:', err))
			}

			const first = await pFirst
			// The primary maps the id to itself, so it stays valid if another instance becomes primary:
			primary.graphicsInstanceIdTracker.addGraphicsId(
				payload.renderTarget,
				first.graphicInstanceId,
				first.graphicInstanceId
			)
			this.lastLoads.set(JSON.stringify(payload.renderTarget), {
				payload,
				graphicInstanceId: first.graphicInstanceId,
				olderUpdates: new Map(),
				lastUpdate: undefined,
				currentStep: undefined,
				stepSeq: 0,
			})

			// Give the mirrors a moment to catch up, so that an action sent right
			// after the load reaches them too — but never wait on a broken one.
			await Promise.race([
				Promise.allSettled(pMirrors),
				new Promise((resolve) => setTimeout(resolve, MIRROR_LOAD_GRACE)),
			])

			return first
		},
		clearGraphics: async (payload) => {
			if (payload.filters) {
				const orgFilters = payload.filters
				const primary = this.firstInstance
				// Every instance has its own graphicInstanceIds: translate the filters for each one.
				const filtersFor = (instance: RendererInstance) =>
					orgFilters.map((orgFilter) => {
						const filter = { ...orgFilter }
						if (filter.graphicInstanceId) {
							if (filter.renderTarget) {
								const ownId = instance.graphicsInstanceIdTracker.getTrackedId(
									filter.renderTarget,
									filter.graphicInstanceId
								)
								// The primary passes an id it has no mapping for as it is (graphics loaded before the server
								// restarted are known by the primary's own ids); an unknown id is answered with "not found"
								filter.graphicInstanceId = ownId ?? (instance === primary ? filter.graphicInstanceId : undefined)
							} else if (instance !== primary) {
								// can't really handle that, so we omit the graphicInstanceId completely
								delete filter.graphicInstanceId
							}
						}
						return filter
					})

				const pResult = primary.api.clearGraphics({ ...payload, filters: filtersFor(primary) })

				// Each instance forgets the ids of what it actually cleared:
				for (const instance of this.restInstances) {
					instance.api
						.clearGraphics({ filters: filtersFor(instance) })
						.then((result) => instance.graphicsInstanceIdTracker.forget(result.graphicInstances))
						.catch((err) => console.error('A mirror Renderer failed to clear graphics:', err))
				}

				const result = await pResult
				// Report the ids the controllers know, not the primary's own:
				const graphicInstances = (result.graphicInstances ?? []).map((cleared) => ({
					...cleared,
					graphicInstanceId:
						primary.graphicsInstanceIdTracker.getPrimaryId(cleared.renderTarget, cleared.graphicInstanceId) ??
						cleared.graphicInstanceId,
				}))
				primary.graphicsInstanceIdTracker.forget(result.graphicInstances)
				for (const cleared of graphicInstances) {
					const targetKey = JSON.stringify(cleared.renderTarget)
					if (this.lastLoads.get(targetKey)?.graphicInstanceId === cleared.graphicInstanceId) {
						this.lastLoads.delete(targetKey)
					}
				}
				return { ...result, graphicInstances }
			} else {
				for (const instance of this.rendererInstances) {
					instance.graphicsInstanceIdTracker.clear()
				}
				this.lastLoads.clear()
				return this.forwardCommand('clearGraphics', payload)
			}
		},

		invokeGraphicUpdateAction: async (payload) => this.handleGraphicsAction('invokeGraphicUpdateAction', payload),
		invokeGraphicPlayAction: async (payload) => this.handleGraphicsAction('invokeGraphicPlayAction', payload),
		invokeGraphicStopAction: async (payload) => this.handleGraphicsAction('invokeGraphicStopAction', payload),
		invokeGraphicCustomAction: async (payload) => this.handleGraphicsAction('invokeGraphicCustomAction', payload),
	}
	async handleGraphicsAction(
		command: keyof RendererAPI.MethodsOnRenderer,
		payload: {
			renderTarget: unknown
			graphicInstanceId: string
			params?: unknown
		}
	): Promise<any> {
		const record = this.lastLoads.get(JSON.stringify(payload.renderTarget))
		// Taken in the same synchronous step as the sends below, so it follows the
		// order in which the instances receive the commands.
		const seq = ++this.commandSeq

		const primary = this.firstInstance
		let pFirst: Promise<any> = Promise.resolve(undefined)
		for (const instance of this.rendererInstances) {
			// Every instance has its own graphicInstanceIds: translate the one the controller sent.
			const ownId = instance.graphicsInstanceIdTracker.getTrackedId(payload.renderTarget, payload.graphicInstanceId)
			if (instance === primary) {
				// An id it has no mapping for is passed as it is (graphics loaded before the server restarted
				// are known by the primary's own ids); an unknown id is answered with "not found"
				pFirst = instance.api[command]({ ...payload, graphicInstanceId: ownId ?? payload.graphicInstanceId } as any)
			} else if (ownId !== undefined) {
				instance.api[command]({ ...payload, graphicInstanceId: ownId } as any).catch(() => {})
			}
		}

		const result = await pFirst

		if (record && record.graphicInstanceId === payload.graphicInstanceId) {
			this.remember(record, command, payload, result, seq)
		}
		// Answer with the id the controller knows, not the primary's own:
		return { ...result, graphicInstanceId: payload.graphicInstanceId }
	}

	/** Records what an accepted command changed, for instances that join later. */
	private remember(
		record: LayerRecord,
		command: keyof RendererAPI.MethodsOnRenderer,
		payload: { params?: unknown },
		result: { result?: { statusCode?: unknown; currentStep?: unknown } } | undefined,
		seq: number
	): void {
		const answer = result?.result
		const statusCode = typeof answer?.statusCode === 'number' ? answer.statusCode : 200
		if (statusCode < 200 || statusCode > 299) return // refused: nothing changed on screen

		if (command === 'invokeGraphicUpdateAction') {
			const data = isPlainObject(payload.params) ? payload.params.data : undefined
			if (data === undefined) return
			const update = { data, seq }
			if (record.lastUpdate === undefined || seq > record.lastUpdate.seq) {
				// The newest so far: the one it follows becomes an older update
				if (record.lastUpdate) foldUpdate(record.olderUpdates, record.lastUpdate)
				record.lastUpdate = update
			} else {
				// An older update that answered late
				foldUpdate(record.olderUpdates, update)
			}
		} else if (command === 'invokeGraphicPlayAction' || command === 'invokeGraphicStopAction') {
			// An older command that answered late doesn't describe the screen any more:
			if (seq < record.stepSeq) return
			record.stepSeq = seq
			// A play answers with the step it reached (none when it played to the end); a stop takes the graphic off air.
			record.currentStep =
				command === 'invokeGraphicPlayAction' && typeof answer?.currentStep === 'number'
					? answer.currentStep
					: undefined
		}
	}
}

/**
 * Shallow-merges an update into the older ones. A field already set by a newer
 * update (higher seq) keeps its value, so the result doesn't depend on the order
 * the answers came back in.
 */
function foldUpdate(
	olderUpdates: Map<string, { value: unknown; seq: number }>,
	update: { data: unknown; seq: number }
): void {
	if (!isPlainObject(update.data)) return // only object data can be merged
	for (const [key, value] of Object.entries<unknown>(update.data)) {
		const known = olderUpdates.get(key)
		if (known === undefined || known.seq < update.seq) olderUpdates.set(key, { value, seq: update.seq })
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
/** Represents a connection to one (1) connected Renderer */
class RendererInstance implements RendererAPI.MethodsOnServer {
	static RandomIndex = 0
	static InternalIdIndex = 0

	public graphicsInstanceIdTracker = new GraphicInstanceIdTracker()

	private isRegistered = false
	public internalId: number
	public info: RendererInfo | undefined
	// private _manifest: (RendererInfo & RendererManifest) | null = null

	/** Methods that can be called on the Renderer */
	public api: RendererAPI.MethodsOnRenderer = {
		// getManifest: async (payload) => this.request('getManifest', payload),
		// listGraphicInstances: async (payload) => this.request('listGraphicInstances', payload),
		getInfo: async (payload) => this.request('getInfo', payload),
		getTargetStatus: async (payload) => this.request('getTargetStatus', payload),
		invokeRendererAction: async (payload) => this.request('invokeRendererAction', payload),
		loadGraphic: async (payload) => this.request('loadGraphic', payload, LOAD_TIMEOUT),
		clearGraphics: async (payload) => this.request('clearGraphics', payload),

		invokeGraphicUpdateAction: async (payload) => this.request('invokeGraphicUpdateAction', payload),
		invokeGraphicPlayAction: async (payload) => this.request('invokeGraphicPlayAction', payload),
		invokeGraphicStopAction: async (payload) => this.request('invokeGraphicStopAction', payload),
		invokeGraphicCustomAction: async (payload) => this.request('invokeGraphicCustomAction', payload),
	}

	constructor(
		private manager: RendererManagerNS,
		private jsonRpcConnection: JSONRPCServerAndClient<void, void>
	) {
		this.internalId = RendererInstance.InternalIdIndex++
	}

	/** Sends a request to the Renderer. Rejects with "Request timeout" if it doesn't answer in time. */
	private async request(method: string, payload: unknown, timeout = RPC_TIMEOUT): Promise<any> {
		this.manager.touchAccount()
		return this.jsonRpcConnection.timeout(timeout).request(method, payload as any)
	}

	public register = async (payload: { info: RendererInfo }): Promise<{ rendererId: string } & VendorExtend> => {
		// JSONRPC METHOD, called by the Renderer
		this.isRegistered = true

		let id: string
		if (payload.info.id === undefined || payload.info.id === '') {
			id = `renderer:${RendererInstance.RandomIndex++}`
		} else {
			id = `renderer-${payload.info.id}`
		}

		this.info = {
			...payload.info,
			id,
		}
		if (!this.info.name) this.info.name = id

		this.manager.registerRenderer(this, this.info.id)

		setTimeout(() => {
			// Ask the renderer for its manifest and initial status
			// this.updateManifest().catch(console.error)
			this.updateInfo().catch(console.error)
		}, 10)
		return {
			rendererId: this.info.id,
		}
	}

	public unregister = async (): Promise<EmptyPayload> => {
		// JSONRPC METHOD, called by the Renderer
		this.isRegistered = false
		this.onClose()
		return {}
	}
	public onClose() {
		this.manager.closeRenderer(this)
	}

	public onInfo = async (payload: { info: RendererInfo }): Promise<EmptyPayload> => {
		// JSONRPC METHOD, called by the Renderer
		if (!this.isRegistered) throw new Error('Renderer is not registered')

		this.info = {
			...payload.info,
			id: this.info?.id ?? 'N/A',
		}
		return {}
	}

	public debug = async (payload: { message: string }): Promise<EmptyPayload> => {
		// JSONRPC METHOD, called by the Renderer
		if (!this.isRegistered) throw new Error('Renderer is not registered')
		console.log('DEBUG Renderer', payload)
		return {}
	}

	// private async updateManifest() {
	// 	const result = await this.api.getManifest({})
	// 	this._manifest = result.rendererManifest
	// }
	public async updateInfo() {
		const result = await this.api.getInfo({})
		this.info = {
			...result.rendererInfo,
			id: this.info?.id ?? 'N/A',
		}
	}
}

class GraphicInstanceIdTracker {
	/** Maps renderTarget -> primaryId (the id the controllers know) -> trackId (this instance's own id) */
	private trackedIds = new Map<string, Map<string, string>>()

	addGraphicsId(renderTarget: unknown, primaryId: string, trackId: string): void {
		const renderTargetKey = JSON.stringify(renderTarget)
		let primaryMap = this.trackedIds.get(renderTargetKey)
		if (!primaryMap) {
			primaryMap = new Map<string, string>()
			this.trackedIds.set(renderTargetKey, primaryMap)
		}

		primaryMap.set(primaryId, trackId)
	}

	getTrackedId(renderTarget: unknown, primaryId: string): string | undefined {
		const renderTargetKey = JSON.stringify(renderTarget)
		const primaryMap = this.trackedIds.get(renderTargetKey)
		if (!primaryMap) {
			return undefined
		}
		const trackedId = primaryMap.get(primaryId)
		return trackedId
	}
	/** The reverse of getTrackedId(): the id the controllers know, for one of this instance's own ids. */
	getPrimaryId(renderTarget: unknown, trackId: string): string | undefined {
		const primaryMap = this.trackedIds.get(JSON.stringify(renderTarget))
		for (const [primaryId, id] of primaryMap ?? []) {
			if (id === trackId) return primaryId
		}
		return undefined
	}
	/** Forgets the mappings to some of this instance's own ids, such as the graphic instances it cleared. */
	forget(graphicInstances: { renderTarget: unknown; graphicInstanceId: string }[] | undefined): void {
		for (const { renderTarget, graphicInstanceId } of graphicInstances ?? []) {
			const primaryMap = this.trackedIds.get(JSON.stringify(renderTarget))
			if (!primaryMap) continue
			for (const [primaryId, id] of primaryMap) {
				if (id === graphicInstanceId) primaryMap.delete(primaryId)
			}
		}
	}
	clear(renderTarget?: unknown) {
		if (renderTarget) {
			const renderTargetKey = JSON.stringify(renderTarget)
			this.trackedIds.delete(renderTargetKey)
		} else {
			this.trackedIds.clear()
		}
	}
}
