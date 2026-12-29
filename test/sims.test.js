// Datalagret mot en låtsas-Firestore i minnet. Inget test når den riktiga databasen.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const db = vi.hoisted(() => ({ data: {}, reads: 0, writes: [], refuse: false, unreadable: null, hold: null, nextId: 1 }))

vi.mock('@/services/firebase', () => ({ db: {}, storage: {}, auth: {} }))
vi.mock('firebase/storage', () => ({ ref: vi.fn(), uploadBytes: vi.fn(), getDownloadURL: vi.fn() }))
vi.mock('firebase/firestore', () => {
  const write = async (what, change) => {
    db.writes.push(what)
    if (db.hold) await db.hold
    if (db.refuse) throw new Error('permission-denied')
    change()
  }
  return {
    collection: (_db, name) => ({ name }),
    doc: (parent, name, id) => (parent.name ? { name: parent.name, id: `new${db.nextId++}` } : { name, id }),
    getDocs: async ({ name }) => {
      db.reads++
      if (db.unreadable === name) throw new Error('unavailable')
      return { docs: Object.entries(db.data[name] || {}).map(([id, d]) => ({ id, data: () => structuredClone(d) })) }
    },
    setDoc: (ref, content) => write(`set ${ref.name}`, () => { db.data[ref.name][ref.id] = structuredClone(content) }),
    updateDoc: (ref, content) => write(`update ${ref.name}`, () => {
      if (!db.data[ref.name][ref.id]) throw new Error('not-found')
      Object.assign(db.data[ref.name][ref.id], structuredClone(content))
    }),
    writeBatch: () => {
      const refs = []
      return {
        delete: (ref) => refs.push(ref),
        commit: () => write(`batch ${refs.length}`, () => refs.forEach(r => { delete db.data[r.name][r.id] }))
      }
    }
  }
})

const { useSimsStore } = await import('@/stores/sims')

const names = (list) => list.map(d => d.name)
const settle = () => new Promise(resolve => setTimeout(resolve))
let release

// Håller kvar skrivningarna tills release() anropas, som en långsam databas
function slowDatabase() {
  db.hold = new Promise(resolve => { release = () => { db.hold = null; resolve() } })
}

beforeEach(() => {
  const memory = new Map()
  vi.stubGlobal('localStorage', { getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)) })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.assign(db, {
    reads: 0, writes: [], refuse: false, unreadable: null, hold: null,
    data: {
      worlds: { w2: { name: 'Second', order: 1 }, w1: { name: 'First', order: 0 }, wp: { name: 'Other save', order: 0, profileId: 'p2' } },
      houses: { h1: { name: 'House', worldId: 'w1' }, h2: { name: 'Neighbour', worldId: 'w2' } },
      sims: { s1: { name: 'Anna', houseId: 'h1', age: 'Adult' }, s2: { name: 'Bo', houseId: 'h2' }, s3: { name: 'Cia', houseId: 'h1' } },
      relationships: { r1: { sim1Id: 's1', sim2Id: 's2', type: 'friend' }, r2: { sim1Id: 's2', sim2Id: 'x', type: 'friend' } },
      diary: { d1: { simId: 's1', text: 'Hello', date: '2026-01-01' }, d2: { simId: 's2', text: 'Kept', date: '2026-01-01' } },
      profiles: { p2: { name: 'Second save' } }
    }
  })
  setActivePinia(createPinia())
})

async function loaded() {
  const store = useSimsStore()
  await store.initializeData()
  db.reads = 0
  return store
}

describe('reading', () => {
  it('reads each collection once, also when several pages ask', async () => {
    const store = useSimsStore()
    expect(store.isLoading).toBe(true)
    await Promise.all([store.initializeData(), store.initializeData()])
    await store.initializeData()
    expect(db.reads).toBe(6)
    expect(store.isLoading).toBe(false)
    expect(names(store.worlds)).toEqual(['First', 'Second'])
  })

  it('reads again when the data is older than five minutes', async () => {
    const store = await loaded()
    vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 1, toFake: ['Date'] })
    db.data.sims.s4 = { name: 'From another device' }
    await store.initializeData()
    vi.useRealTimers()
    expect(names(store.sims)).toContain('From another device')
  })

  it('switches save file without reading', async () => {
    const store = await loaded()
    store.switchProfile('p2')
    expect(names(store.worlds)).toEqual(['Other save'])
    expect(store.sims).toEqual([])
    store.switchProfile('default')
    expect(names(store.worlds)).toEqual(['First', 'Second'])
    expect(db.reads).toBe(0)
  })

  it('says so when a collection can not be read, shows the others and tries again', async () => {
    db.unreadable = 'diary'
    const store = useSimsStore()
    await store.initializeData()
    expect(store.loadError).toBe('unavailable')
    expect(store.sims).toHaveLength(3)
    db.unreadable = null
    await store.initializeData()
    expect(store.loadError).toBe(null)
    expect(store.diaryEntries).toHaveLength(2)
  })
})

describe('saving', () => {
  it('shows a new Sim before the database has answered, and saves the same Sim', async () => {
    const store = await loaded()
    slowDatabase()
    const sim = store.addSim({ name: 'Dan', houseId: 'h1', traits: ['Cheerful'] })
    expect(store.getSimById(sim.id).name).toBe('Dan')
    expect(store.hasUnsaved).toBe(true)
    expect(db.data.sims[sim.id]).toBeUndefined()
    release()
    await settle()
    expect(store.hasUnsaved).toBe(false)
    expect(names(store.sims)).toEqual(['Anna', 'Bo', 'Cia', 'Dan'])
    expect(db.data.sims[sim.id]).toMatchObject({ name: 'Dan', profileId: 'default', traits: ['Cheerful'] })
    expect(db.data.sims[sim.id].createdAt).toBeTruthy()
  })

  it('keeps its own copy, so a form that is edited again changes nothing', async () => {
    const store = await loaded()
    const form = { name: 'Dan', traits: ['Cheerful'] }
    const sim = store.addSim(form)
    form.traits.push('Mean')
    await settle()
    expect(store.getSimById(sim.id).traits).toEqual(['Cheerful'])
  })

  it('puts back an update that was refused, and saves it when you try again', async () => {
    const store = await loaded()
    db.refuse = true
    store.updateSim('s1', { name: 'Anna Berg' })
    expect(store.getSimById('s1')).toMatchObject({ name: 'Anna Berg', age: 'Adult' })
    await settle()
    expect(store.getSimById('s1').name).toBe('Anna')
    expect(store.failed).toHaveLength(1)
    expect(store.hasUnsaved).toBe(true)

    db.refuse = false
    await store.retryFailed()
    expect(store.getSimById('s1').name).toBe('Anna Berg')
    expect(db.data.sims.s1.name).toBe('Anna Berg')
    expect(store.failed).toHaveLength(0)
  })

  it('keeps a later change to the same Sim when an earlier one is refused', async () => {
    const store = await loaded()
    slowDatabase()
    db.refuse = true
    store.updateSim('s1', { name: 'Refused', age: 'Elder' })
    release()
    await settle()
    db.refuse = false
    store.updateSim('s1', { name: 'Saved' })
    await settle()
    expect(store.getSimById('s1')).toMatchObject({ name: 'Saved', age: 'Adult' })
  })

  it('can add a house to a world that is still being saved', async () => {
    const store = await loaded()
    slowDatabase()
    const world = store.addWorld({ name: 'New' })
    store.addHouse({ name: 'New house', worldId: world.id })
    expect(names(store.getHousesByWorld(world.id))).toEqual(['New house'])
    expect(world.order).toBe(2)
    release()
    await settle()
    expect(Object.values(db.data.houses).find(h => h.name === 'New house').worldId).toBe(world.id)
  })

  it('leaves a refused change in its own save file after a switch', async () => {
    const store = await loaded()
    slowDatabase()
    db.refuse = true
    store.deleteSim('s1')
    store.switchProfile('p2')
    release()
    await settle()
    expect(store.sims).toEqual([])
    store.switchProfile('default')
    expect(names(store.sims)).toEqual(['Anna', 'Bo', 'Cia'])
  })
})

describe('deleting', () => {
  it('removes a world with its houses, Sims, relationships and diary in one write', async () => {
    const store = await loaded()
    store.deleteWorld('w1')
    expect([store.worlds, store.houses, store.sims].map(names)).toEqual([['Second'], ['Neighbour'], ['Bo']])
    await settle()
    expect(db.writes).toEqual(['batch 6'])
    expect(Object.fromEntries(Object.entries(db.data).map(([name, docs]) => [name, Object.keys(docs)]))).toEqual({
      worlds: ['w2', 'wp'], houses: ['h2'], sims: ['s2'], relationships: ['r2'], diary: ['d2'], profiles: ['p2']
    })
  })

  it('removes a house with its Sims, and one Sim with its relationships and diary', async () => {
    const store = await loaded()
    store.deleteHouse('h2')
    expect(names(store.sims)).toEqual(['Anna', 'Cia'])
    expect(store.relationships).toEqual([])
    store.deleteSim('s1')
    expect(store.diaryEntries).toEqual([])
    await settle()
    expect(Object.keys(db.data.sims)).toEqual(['s3'])
    expect(Object.keys(db.data.worlds)).toHaveLength(3)
  })

  it('puts everything back in its place when the delete is refused', async () => {
    const store = await loaded()
    db.refuse = true
    store.deleteWorld('w1')
    expect(names(store.sims)).toEqual(['Bo'])
    await settle()
    expect(names(store.worlds)).toEqual(['First', 'Second'])
    expect(names(store.sims)).toEqual(['Anna', 'Bo', 'Cia'])
    expect(store.relationships).toHaveLength(2)
    expect(store.diaryEntries).toHaveLength(2)
    store.dismissFailed()
    expect(store.hasUnsaved).toBe(false)
  })

  it('goes back to the default save when the active one is deleted, and never deletes the default', async () => {
    const store = await loaded()
    store.switchProfile('p2')
    store.deleteProfile('p2')
    expect(store.activeProfileId).toBe('default')
    expect(names(store.profiles)).toEqual(['Default Save'])
    store.deleteProfile('default')
    await settle()
    expect(db.writes).toEqual(['batch 1'])
  })
})
