<template>
  <div id="app" class="min-h-screen sims-bg">
    <router-view />
    <template v-if="authStore.isAuthenticated">
      <MusicPlayer />
      <SaveStatus />
    </template>
  </div>
</template>

<script setup>
import { onMounted, watch } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useSimsStore } from '@/stores/sims'
import MusicPlayer from '@/components/MusicPlayer.vue'
import SaveStatus from '@/components/SaveStatus.vue'

const authStore = useAuthStore()
const simsStore = useSimsStore()

// Every page needs the data, also when it is opened directly or reloaded
watch(() => authStore.isAuthenticated, (isAuthenticated) => {
  if (isAuthenticated) simsStore.initializeData()
})

onMounted(() => {
  // Restore session from localStorage (router guard handles redirects)
  authStore.checkSession()
})
</script>
