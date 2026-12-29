<template>
  <!-- Shown only when something could not be saved or loaded -->
  <div v-if="message" role="alert" class="fixed bottom-4 left-4 right-20 sm:right-auto sm:max-w-sm z-[60] s2-panel p-4">
    <p class="font-bold text-red-600">{{ message }}</p>
    <div class="flex gap-3 mt-3">
      <button class="s2-btn" @click="tryAgain">Try again</button>
      <button v-if="simsStore.failed.length" class="s2-btn-ghost px-4 py-2" @click="simsStore.dismissFailed()">
        Skip
      </button>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted } from 'vue'
import { useSimsStore } from '@/stores/sims'

const simsStore = useSimsStore()

const message = computed(() => {
  const count = simsStore.failed.length
  if (count) return count === 1 ? 'Your last change was not saved.' : `${count} changes were not saved.`
  return simsStore.loadError ? 'Could not load your Sims.' : ''
})

function tryAgain() {
  if (simsStore.failed.length) simsStore.retryFailed()
  else simsStore.initializeData()
}

// Changes show before they are saved, so closing the page too early must not lose them quietly
function warnIfUnsaved(event) {
  if (simsStore.hasUnsaved) event.preventDefault()
}

onMounted(() => window.addEventListener('beforeunload', warnIfUnsaved))
onUnmounted(() => window.removeEventListener('beforeunload', warnIfUnsaved))
</script>
