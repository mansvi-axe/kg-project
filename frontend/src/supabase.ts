
import { createClient } from '@supabase/supabase-js'

const supabaseUrl = 'https://gggfntrjmrmvdxihqehr.supabase.co'

const supabaseKey = 'sb_publishable_QWBF0N5opgvTGT3CW96HkQ_Kgpd4W34'

export const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
    storage: window.localStorage
  }
})
