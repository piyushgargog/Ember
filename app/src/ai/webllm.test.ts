import { afterEach, expect, test, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { useWebDownload, webDownload, WEB_MODELS } from './webllm'

const model = { ...WEB_MODELS[1], bytes: 4, sha256: createHash('sha256').update(Uint8Array.of(1, 2, 3, 4)).digest('hex') }

function setUpDownload() {
  let storedSize = 0
  let pendingSize = 0
  const writer = {
    write: vi.fn(async (chunk: Uint8Array) => { pendingSize += chunk.length }),
    close: vi.fn(async () => { storedSize = pendingSize }),
    abort: vi.fn(async () => { pendingSize = 0 }),
  }
  const directory = {
    getFileHandle: async () => ({
      getFile: async () => ({ size: storedSize }),
      createWritable: async () => writer,
    }),
    removeEntry: async () => {},
  }
  const request = vi.fn(async (_name: string, _options: unknown, work: (lock: object) => Promise<void>) => work({}))
  vi.stubGlobal('navigator', {
    locks: { request },
    storage: { getDirectory: async () => ({ getDirectoryHandle: async () => directory }) },
  })
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const fetchModel = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start: (controller) => { stream = controller } })))
  vi.stubGlobal('fetch', fetchModel)
  return { fetchModel, request, writer, stream: () => stream }
}

afterEach(() => {
  vi.unstubAllGlobals()
  useWebDownload.setState({ status: 'idle' }, true)
})

test('download progress survives a Settings unsubscribe and prevents a second transfer', async () => {
  const { fetchModel, request, writer, stream } = setUpDownload()
  const leaveSettings = useWebDownload.subscribe(() => {})
  const download = webDownload(model)
  await vi.waitFor(() => expect(fetchModel).toHaveBeenCalledTimes(1))
  stream().enqueue(Uint8Array.of(1, 2))
  await vi.waitFor(() => expect(useWebDownload.getState()).toMatchObject({ status: 'downloading', received: 2, total: 4 }))
  leaveSettings()
  expect(useWebDownload.getState()).toMatchObject({ status: 'downloading', received: 2 })
  await webDownload(model)
  expect(request).toHaveBeenCalledTimes(1)
  stream().enqueue(Uint8Array.of(3, 4))
  stream().close()
  await download
  expect(writer.close).toHaveBeenCalledOnce()
  expect(useWebDownload.getState()).toEqual({ status: 'ready' })
  await webDownload(model)
  expect(fetchModel).toHaveBeenCalledTimes(1)
})

test('stops an incomplete download before committing it', async () => {
  const { fetchModel, writer, stream } = setUpDownload()
  const download = webDownload(model)
  const failed = expect(download).rejects.toThrow('Download incomplete.')
  await vi.waitFor(() => expect(fetchModel).toHaveBeenCalledTimes(1))
  stream().enqueue(Uint8Array.of(1, 2))
  stream().close()
  await failed
  expect(writer.abort).toHaveBeenCalledOnce()
  expect(writer.close).not.toHaveBeenCalled()
  expect(useWebDownload.getState()).toMatchObject({ status: 'error' })
})
