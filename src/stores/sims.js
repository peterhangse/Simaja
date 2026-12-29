import { defineStore } from 'pinia'
import { ref, shallowRef, computed } from 'vue'
import { db, storage } from '@/services/firebase'
import { collection, doc, getDocs, setDoc, updateDoc, writeBatch } from 'firebase/firestore'
import { ref as storageRef, uploadBytes, getDownloadURL } from 'firebase/storage'

const COLLECTIONS = ['worlds', 'houses', 'sims', 'relationships', 'diary', 'profiles']

// How long the loaded data is used before a visit to the dashboard reads it again
const FRESH_FOR_MS = 5 * 60 * 1000

export const useSimsStore = defineStore('sims', () => {
  // State
  // `saved` is what the database has. `waiting` holds the changes that are on their way there.
  // Everything on screen is `saved` with the waiting changes on top, so a change shows at once
  // and disappears again by itself if the database says no.
  const saved = shallowRef(Object.fromEntries(COLLECTIONS.map(name => [name, []])))
  const waiting = shallowRef([])
  const failed = shallowRef([])
  const activeProfileId = ref(localStorage.getItem('simaja_profile') || 'default')
  const isLoading = ref(true)
  const loadError = ref(null)
  let loadedAt = 0
  let loading = null

  const shown = computed(() => waiting.value.reduce((docs, change) => change.apply(docs), saved.value))
  const hasUnsaved = computed(() => waiting.value.length > 0 || failed.value.length > 0)

  // All save files are in memory. These show the active one, so switching needs no new read.
  const inProfile = (name) => computed(() => shown.value[name].filter(d => matchesProfile(d.profileId)))
  const worldsInProfile = inProfile('worlds')
  const worlds = computed(() => [...worldsInProfile.value].sort((a, b) => (a.order || 0) - (b.order || 0)))
  const houses = inProfile('houses')
  const sims = inProfile('sims')
  const relationships = inProfile('relationships')
  const diaryEntries = inProfile('diary')
  const profiles = computed(() => shown.value.profiles.some(p => p.id === 'default')
    ? shown.value.profiles
    : [{ id: 'default', name: 'Default Save' }, ...shown.value.profiles])

  // Profile helper — matches documents to active profile
  function matchesProfile(docProfileId) {
    const pid = activeProfileId.value
    if (pid === 'default') return !docProfileId || docProfileId === 'default'
    return docProfileId === pid
  }

  // Computed
  const getWorldById = computed(() => (id) => worlds.value.find(w => w.id === id))
  const getHouseById = computed(() => (id) => houses.value.find(h => h.id === id))
  const getSimById = computed(() => (id) => sims.value.find(s => s.id === id))
  
  const getHousesByWorld = computed(() => (worldId) => 
    houses.value.filter(h => h.worldId === worldId)
  )
  
  const getSimsByHouse = computed(() => (houseId) => 
    sims.value.filter(s => s.houseId === houseId)
  )
  
  const getSimsByWorld = computed(() => (worldId) => {
    const worldHouses = houses.value.filter(h => h.worldId === worldId)
    const houseIds = worldHouses.map(h => h.id)
    return sims.value.filter(s => houseIds.includes(s.houseId))
  })

  const getRelationshipsForSim = computed(() => (simId) => 
    relationships.value.filter(r => r.sim1Id === simId || r.sim2Id === simId)
  )

  const getDiaryForSim = computed(() => (simId) => 
    diaryEntries.value
      .filter(d => d.simId === simId)
      .sort((a, b) => new Date(b.date) - new Date(a.date))
  )

  // Planned / Active sims
  const activeSims = computed(() => sims.value.filter(s => s.status !== 'planned'))
  const plannedSims = computed(() => sims.value.filter(s => s.status === 'planned'))

  // Saving
  // Shows the change, sends it, and keeps it in `failed` if it was refused, so nothing typed is lost.
  async function save(change) {
    waiting.value = [...waiting.value, change]
    let error = null
    try {
      await change.send()
    } catch (err) {
      console.error('Could not save:', err)
      error = err
    }
    if (error) {
      failed.value = [...failed.value, change]
      loadedAt = 0 // read the database again on the next visit
    } else {
      saved.value = change.apply(saved.value)
    }
    waiting.value = waiting.value.filter(c => c !== change)
  }

  function retryFailed() {
    const changes = failed.value
    failed.value = []
    return Promise.all(changes.map(save))
  }

  function dismissFailed() {
    failed.value = []
  }

  // The form that sent the data can be edited again, so the store keeps its own copy.
  const copy = (data) => JSON.parse(JSON.stringify(data))

  function add(name, data) {
    const target = doc(collection(db, name)) // the id is made here, so the item can be used at once
    const content = copy(data)
    const item = { id: target.id, ...content }
    save({
      apply: docs => ({ ...docs, [name]: [...docs[name].filter(d => d.id !== item.id), item] }),
      send: async () => setDoc(target, content)
    })
    return item
  }

  function update(name, id, data) {
    const content = copy(data)
    save({
      apply: docs => ({ ...docs, [name]: docs[name].map(d => (d.id === id ? { ...d, ...content } : d)) }),
      send: async () => updateDoc(doc(db, name, id), content)
    })
  }

  // Removes documents from several collections at once: all or nothing.
  function remove(idsByCollection) {
    const entries = Object.entries(idsByCollection).map(([name, ids]) => [name, new Set(ids)])
    save({
      apply: docs => entries.reduce(
        (all, [name, ids]) => ({ ...all, [name]: all[name].filter(d => !ids.has(d.id)) }), docs),
      send: async () => {
        const batch = writeBatch(db)
        entries.forEach(([name, ids]) => ids.forEach(id => batch.delete(doc(db, name, id))))
        await batch.commit()
      }
    })
  }

  const inActiveProfile = (data) => ({
    ...data,
    profileId: activeProfileId.value,
    createdAt: new Date().toISOString()
  })

  // What goes when these sims are deleted: the sims, their relationships and their diary
  function simsAndTheirData(simIds) {
    const ids = new Set(simIds)
    return {
      relationships: relationships.value.filter(r => ids.has(r.sim1Id) || ids.has(r.sim2Id)).map(r => r.id),
      diary: diaryEntries.value.filter(d => ids.has(d.simId)).map(d => d.id),
      sims: simIds
    }
  }

  // Actions - Worlds
  const addWorld = (data) => add('worlds', { ...inActiveProfile(data), order: worlds.value.length })
  const updateWorld = (id, data) => update('worlds', id, data)

  function deleteWorld(id) {
    const houseIds = getHousesByWorld.value(id).map(h => h.id)
    remove({ ...simsAndTheirData(getSimsByWorld.value(id).map(s => s.id)), houses: houseIds, worlds: [id] })
  }

  // Actions - Houses
  const addHouse = (data) => add('houses', inActiveProfile(data))
  const updateHouse = (id, data) => update('houses', id, data)

  function deleteHouse(id) {
    remove({ ...simsAndTheirData(getSimsByHouse.value(id).map(s => s.id)), houses: [id] })
  }

  // Actions - Sims
  const addSim = (data) => add('sims', inActiveProfile(data))
  const updateSim = (id, data) => update('sims', id, data)
  const deleteSim = (id) => remove(simsAndTheirData([id]))

  // Actions - Relationships and diary
  const addRelationship = (data) => add('relationships', inActiveProfile(data))
  const deleteRelationship = (id) => remove({ relationships: [id] })
  const addDiaryEntry = (data) => add('diary', inActiveProfile(data))
  const deleteDiaryEntry = (id) => remove({ diary: [id] })

  // Image upload
  async function uploadImage(file, path) {
    try {
      const imageRef = storageRef(storage, path)
      await uploadBytes(imageRef, file)
      const url = await getDownloadURL(imageRef)
      return url
    } catch (err) {
      console.error('Could not upload image:', err)
      throw err
    }
  }

  // Loading
  // Reads all data. Called again it uses what is already in memory, until it is five minutes old.
  function initializeData() {
    if (loading) return loading
    if (Date.now() - loadedAt < FRESH_FOR_MS || waiting.value.length > 0) return Promise.resolve()
    loading = readAll().finally(() => { loading = null })
    return loading
  }

  async function readAll() {
    // A collection that can't be read keeps what it had, so the others still show
    const results = await Promise.allSettled(COLLECTIONS.map(name => getDocs(collection(db, name))))
    const read = {}
    let error = null
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        read[COLLECTIONS[i]] = result.value.docs.map(d => ({ id: d.id, ...d.data() }))
      } else {
        console.error(`Could not read ${COLLECTIONS[i]}:`, result.reason)
        error = result.reason
      }
    })
    saved.value = { ...saved.value, ...read }
    loadError.value = error ? error.message : null
    loadedAt = error ? 0 : Date.now()
    isLoading.value = false
  }

  // Profiles
  const addProfile = (name) => add('profiles', { name, createdAt: new Date().toISOString() })

  function deleteProfile(profileId) {
    if (profileId === 'default') return
    remove({ profiles: [profileId] })
    // If we deleted the active profile, switch to default
    if (activeProfileId.value === profileId) switchProfile('default')
  }

  function switchProfile(profileId) {
    activeProfileId.value = profileId
    localStorage.setItem('simaja_profile', profileId)
  }

  return {
    // State
    worlds,
    houses,
    sims,
    relationships,
    diaryEntries,
    profiles,
    activeProfileId,
    isLoading,
    loadError,
    failed,
    hasUnsaved,
    
    // Computed
    getWorldById,
    getHouseById,
    getSimById,
    getHousesByWorld,
    getSimsByHouse,
    getSimsByWorld,
    getRelationshipsForSim,
    getDiaryForSim,
    activeSims,
    plannedSims,
    
    // Actions
    initializeData,
    retryFailed,
    dismissFailed,
    addWorld,
    updateWorld,
    deleteWorld,
    addHouse,
    updateHouse,
    deleteHouse,
    addSim,
    updateSim,
    deleteSim,
    addRelationship,
    deleteRelationship,
    addDiaryEntry,
    deleteDiaryEntry,
    uploadImage,
    addProfile,
    deleteProfile,
    switchProfile
  }
})
