import { supabase } from './supabase'

export async function saveProblemLogToSupabase(data: {
  productionDate: string
  machineName: string
  machineId?: string
  shift: string
  problemType: 'Shortfall' | 'Rejection'
  shortfallReason?: string
  rejectionReason?: string
  problemDescription?: string
}) {
  const { error } = await supabase
    .from('machine_problem_logs')
    .insert({
      production_date: data.productionDate,
      machine_name: data.machineName,
      machine_id: data.machineId || null,
      shift: data.shift,
      problem_type: data.problemType,
      shortfall_reason: data.shortfallReason || null,
      rejection_reason: data.rejectionReason || null,
      problem_description: data.problemDescription || null,
      status: 'Pending',
    })

  if (error) {
    throw error
  }

  return { success: true }
}