import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { useAuth } from '@/features/auth'
import {
  addAppointmentParticipant, cancelAppointment, createAppointment,
  createAppointmentSeries, createAvailability, createClassAppointment, createScheduleGrid, getSchedule, listAvailability,
  listScheduleGrids, updateAppointment, updateAppointmentOccurrences, updateAppointmentParticipantStatus, updateAvailability,
  type AppointmentRecord, type AttendanceMode, type AvailabilityKind,
  type AvailabilityPayload, type AvailabilityRule, type ScheduleGridPurpose, type ScheduleGridRecord,
  type ScheduleOption, type SchedulePayload,
} from '@/features/schedule'
import { Button, Card, EmptyState, ErrorState, LoadingState, StatusBadge } from '@/shared/ui'

const weekdays = ['', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado', 'domingo']
const kinds: Record<AvailabilityKind, string> = {
  working_hours: 'Expediente', break: 'Intervalo', unavailable: 'Indisponibilidade', vacation: 'Férias',
}
const attendanceModeLabels: Record<AttendanceMode, string> = {
  any: 'Qualquer (individual ou coletivo)',
  individual: 'Individual (1 paciente)',
  collective: 'Coletivo (turma)',
}
const purposeLabels: Record<ScheduleGridPurpose, string> = {
  regular: 'Regular',
  replacement: 'Reposição',
  both: 'Regular e reposição',
}
const participantStates = {
  booked: 'Reservado', confirmed: 'Confirmado', attended: 'Presente',
  absent: 'Falta', cancelled: 'Cancelado',
} as const
const localValue = (value: string) => {
  const date = new Date(value)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}
function parseLocalDate(iso: string) {
  const [year, month, day] = iso.split('-').map(Number)
  return new Date(year, (month || 1) - 1, day || 1)
}

const scheduleSpanMs = 90 * 24 * 60 * 60 * 1000

function scheduleWindow(visibleFrom?: string, visibleTo?: string, extraStart?: string) {
  const startOfToday = new Date()
  startOfToday.setHours(0, 0, 0, 0)
  let from = visibleFrom ? parseLocalDate(visibleFrom) : startOfToday
  const weekEnd = visibleTo ? parseLocalDate(visibleTo) : from
  let to = new Date(Math.max(from.getTime() + scheduleSpanMs, weekEnd.getTime()))
  if (extraStart) {
    const extra = new Date(extraStart)
    if (!Number.isNaN(extra.getTime())) {
      const extraDay = new Date(extra.getFullYear(), extra.getMonth(), extra.getDate())
      if (extraDay < from) from = extraDay
      if (extra > to) to = extra
      if (to.getTime() - from.getTime() > scheduleSpanMs) {
        if (extraDay < parseLocalDate(visibleFrom ?? formatFallback(startOfToday))) {
          to = new Date(from.getTime() + scheduleSpanMs)
        } else {
          from = new Date(to.getTime() - scheduleSpanMs)
        }
      }
    }
  }
  return { from: from.toISOString(), to: to.toISOString() }
}

function formatFallback(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}
const clock = (value: string | null) => {
  const time = value?.slice(0, 5) ?? ''
  return time || null
}
const toAvailabilityInput = (item: AvailabilityRule, active = item.active) => {
  const weekly = item.kind === 'working_hours' || item.kind === 'break'
  return {
    active, kind: item.kind, label: item.label,
    professionalId: item.professionalId, unitId: item.unitId, timezone: item.timezone,
    weekday: weekly ? item.weekday : null,
    localStartTime: weekly ? clock(item.localStartTime) : null,
    localEndTime: weekly ? clock(item.localEndTime) : null,
    startsAt: weekly ? null : item.startsAt,
    endsAt: weekly ? null : item.endsAt,
    clientLimit: item.kind === 'working_hours' ? item.clientLimit : null,
    modalityId: item.kind === 'working_hours' ? (item.modalityId ?? null) : null,
    serviceId: item.kind === 'working_hours' ? (item.serviceId ?? null) : null,
    attendanceMode: item.kind === 'working_hours' ? (item.attendanceMode ?? null) : null,
  }
}

export interface BookingPrefill {
  mode: 'individual' | 'class'
  date: string
  time: string
  professionalId: string
  unitId: string
  serviceId?: string
  modalityId?: string
  capacity?: number
}

export interface ScheduleSnapshot {
  appointments: AppointmentRecord[]
  rules: AvailabilityRule[]
  professionals: ScheduleOption[]
  clients: ScheduleOption[]
  services: ScheduleOption[]
  modalities: ScheduleOption[]
  canManage: boolean
}

interface ScheduleOperationsProps {
  visibleFrom?: string
  visibleTo?: string
  preferredDate?: string
  composeRequest?: number
  bookingPrefill?: BookingPrefill | null
  refreshToken?: number
  onAppointments?: (items: AppointmentRecord[]) => void
  onSnapshot?: (snapshot: ScheduleSnapshot) => void
}

type AppointmentEditorMode = 'individual' | 'class' | 'series' | 'enroll'

export function ScheduleOperations({
  visibleFrom,
  visibleTo,
  preferredDate,
  composeRequest = 0,
  bookingPrefill = null,
  refreshToken = 0,
  onAppointments,
  onSnapshot,
}: ScheduleOperationsProps = {}) {
  const { session } = useAuth()
  const [schedule, setSchedule] = useState<SchedulePayload | null>(null)
  const [availability, setAvailability] = useState<AvailabilityPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [appointmentEditor, setAppointmentEditor] = useState(false)
  const [appointmentMode, setAppointmentMode] = useState<AppointmentEditorMode>('individual')
  const [ruleEditor, setRuleEditor] = useState(false)
  const [appointment, setAppointment] = useState<AppointmentRecord | null>(null)
  const [rule, setRule] = useState<AvailabilityRule | null>(null)
  const [ruleKind, setRuleKind] = useState<AvailabilityKind>('working_hours')
  const [selectedWeekdays, setSelectedWeekdays] = useState<number[]>([1])
  const [ruleAttendanceMode, setRuleAttendanceMode] = useState<AttendanceMode | ''>('')
  const [ruleClientLimit, setRuleClientLimit] = useState<number>(1)
  const [includeParticipants, setIncludeParticipants] = useState(false)
  const [resourceUnitId, setResourceUnitId] = useState('')
  const [resourceRoomId, setResourceRoomId] = useState('')
  const [selectedProfessionalId, setSelectedProfessionalId] = useState('')
  const [selectedServiceId, setSelectedServiceId] = useState('')
  const [selectedModalityId, setSelectedModalityId] = useState('')
  const [selectedStartsAt, setSelectedStartsAt] = useState('')
  const [selectedClassCapacity, setSelectedClassCapacity] = useState(4)
  const [selectedEnrollClassId, setSelectedEnrollClassId] = useState('')
  const [extraPeriods, setExtraPeriods] = useState<Array<{ start: string; end: string }>>([])
  const [gridEditor, setGridEditor] = useState(false)
  const [gridWeekdays, setGridWeekdays] = useState<number[]>([1])
  const [grids, setGrids] = useState<ScheduleGridRecord[]>([])
  const organization = session?.organizations.find(({ id }) => id === session.organizationId)
  const isAdmin = organization?.roleCode === 'owner' || organization?.roleCode === 'admin'
  const canRead = organization?.permissions.includes('schedule.read') ?? false
  const canManage = organization?.permissions.includes('schedule.manage') ?? false
  const canManageAvailability = canManage && isAdmin

  async function load(extraStart?: string) {
    if (!session?.organizationId || !canRead) { setLoading(false); return }
    setLoading(true); setError(null)
    try {
      const dates = scheduleWindow(visibleFrom, visibleTo, extraStart)
      const [nextSchedule, nextAvailability] = await Promise.all([
        getSchedule(session.organizationId, dates.from, dates.to), listAvailability(session.organizationId),
      ])
      if (Array.isArray(nextSchedule.appointments) && Array.isArray(nextAvailability.rules)) {
        setSchedule(nextSchedule); setAvailability(nextAvailability)
        onAppointments?.(nextSchedule.appointments)
        onSnapshot?.({
          appointments: nextSchedule.appointments,
          rules: nextAvailability.rules,
          professionals: nextSchedule.professionals ?? [],
          clients: nextSchedule.clients ?? [],
          services: nextSchedule.services ?? [],
          modalities: nextSchedule.modalities ?? [],
          canManage,
        })
        try {
          const listed = await listScheduleGrids(session.organizationId)
          setGrids(Array.isArray(listed) ? listed : [])
        } catch {
          setGrids([])
        }
      }
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Não foi possível carregar a agenda operacional.')
    } finally { setLoading(false) }
  }
  useEffect(() => { void load() }, [session?.organizationId, canRead, visibleFrom, visibleTo, refreshToken])
  useEffect(() => {
    if (!composeRequest || !canManage) return
    setAppointment(null)
    setRuleEditor(false)
    setRule(null)
    setGridEditor(false)
    if (bookingPrefill) {
      setAppointmentMode(bookingPrefill.mode)
      setSelectedProfessionalId(bookingPrefill.professionalId)
      setResourceUnitId(bookingPrefill.unitId)
      setResourceRoomId('')
      setSelectedServiceId(bookingPrefill.serviceId ?? '')
      setSelectedModalityId(bookingPrefill.modalityId ?? '')
      setSelectedStartsAt(`${bookingPrefill.date}T${bookingPrefill.time}`)
      setSelectedClassCapacity(Math.max(2, bookingPrefill.capacity ?? 4))
    } else {
      setAppointmentMode('individual')
      setSelectedProfessionalId('')
      setResourceUnitId('')
      setResourceRoomId('')
      setSelectedServiceId('')
      setSelectedModalityId('')
      setSelectedStartsAt(preferredDate ? `${preferredDate}T10:00` : '')
      setSelectedClassCapacity(4)
    }
    setAppointmentEditor(true)
  }, [composeRequest, canManage, bookingPrefill])

  const openClasses = useMemo(() => {
    if (!schedule) return []
    return schedule.appointments.filter(
      (item) => item.appointmentType === 'class' && item.status === 'scheduled' && item.occupancy < item.capacity,
    )
  }, [schedule])

  const bookingContext = useMemo(() => {
    if (!schedule || !availability || appointmentMode === 'enroll') return null
    const pro = schedule.professionals.find((item) => item.id === selectedProfessionalId)
    const service = schedule.services.find((item) => item.id === selectedServiceId)
    const modality = schedule.modalities?.find((item) => item.id === selectedModalityId)
    const chosenStart = selectedStartsAt ? new Date(selectedStartsAt) : null
    const validDate = chosenStart && !Number.isNaN(chosenStart.getTime()) ? chosenStart : null

    let matchingRules: AvailabilityRule[] = []
    let blockingRules: AvailabilityRule[] = []
    let sameSlotClasses: AppointmentRecord[] = []

    if (validDate && selectedProfessionalId) {
      const jsDay = validDate.getDay()
      const isoWeekday = jsDay === 0 ? 7 : jsDay
      const hhmm = `${String(validDate.getHours()).padStart(2, '0')}:${String(validDate.getMinutes()).padStart(2, '0')}`
      matchingRules = availability.rules.filter((item) => (
        item.active
        && item.kind === 'working_hours'
        && item.professionalId === selectedProfessionalId
        && (!resourceUnitId || item.unitId === resourceUnitId)
        && item.weekday === isoWeekday
        && (item.localStartTime?.slice(0, 5) ?? '') <= hhmm
        && (item.localEndTime?.slice(0, 5) ?? '') > hhmm
      ))
      blockingRules = availability.rules.filter((item) => {
        if (!item.active || item.kind === 'working_hours' || item.professionalId !== selectedProfessionalId) return false
        if (item.weekday === isoWeekday && item.localStartTime && item.localEndTime) {
          return item.localStartTime.slice(0, 5) <= hhmm && item.localEndTime.slice(0, 5) > hhmm
        }
        if (item.startsAt && item.endsAt) {
          return new Date(item.startsAt) <= validDate && new Date(item.endsAt) > validDate
        }
        return false
      })
      sameSlotClasses = schedule.appointments.filter((item) => (
        item.appointmentType === 'class'
        && item.status === 'scheduled'
        && item.professional.id === selectedProfessionalId
        && new Date(item.startsAt) <= validDate
        && new Date(item.endsAt) > validDate
      ))
    }

    return { pro, service, modality, validDate, matchingRules, blockingRules, sameSlotClasses }
  }, [schedule, availability, appointmentMode, selectedProfessionalId, resourceUnitId, selectedServiceId, selectedModalityId, selectedStartsAt])

  async function saveAppointment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!session?.organizationId) return
    const data = new FormData(event.currentTarget)
    setError(null)
    if (appointmentMode === 'enroll') {
      const targetClassId = String(data.get('enrollClassId') || '')
      const targetClientId = String(data.get('enrollClientId') || '')
      if (!targetClassId || !targetClientId) {
        setError('Escolha a turma e o paciente para concluir o vínculo.')
        return
      }
      try {
        await addAppointmentParticipant(session.organizationId, targetClassId, targetClientId)
        setMessage('Paciente vinculado à turma com sucesso.')
        setAppointmentEditor(false)
        setSelectedEnrollClassId('')
        await load()
      } catch (requestError) {
        setError(requestError instanceof Error ? requestError.message : 'Não foi possível vincular o paciente à turma.')
      }
      return
    }
    const roomId = String(data.get('roomId') || '') || null
    const shared = {
      unitId: String(data.get('unitId')),
      professionalId: String(data.get('professionalId')),
      roomId,
      startsAt: new Date(String(data.get('startsAt'))).toISOString(),
      equipment: data.getAll('equipmentIds').map((equipmentId) => ({
        equipmentId: String(equipmentId),
        quantity: Number(data.get(`equipmentQuantity:${String(equipmentId)}`)),
      })),
    }
    const creatingClass = !appointment && appointmentMode === 'class'
    try {
      if (creatingClass) {
        const capacity = Number(data.get('capacity'))
        const room = schedule?.rooms.find((item) => item.id === roomId)
        if (room?.capacity && capacity > room.capacity) {
          throw new Error(`A sala ${room.name} comporta até ${room.capacity} alunos. Reduza a capacidade da turma ou escolha outra sala.`)
        }
        await createClassAppointment(session.organizationId, {
          ...shared,
          modalityId: String(data.get('modalityId') || ''),
          durationMinutes: Number(data.get('durationMinutes')),
          capacity,
          clientIds: includeParticipants ? data.getAll('clientIds').map(String).filter(Boolean) : [],
        })
      } else if (appointment?.recurrence) {
        await updateAppointmentOccurrences(session.organizationId, appointment.id, {
          ...shared, serviceId: String(data.get('serviceId')), clientId: String(data.get('clientId')),
          scope: String(data.get('scope')) as 'single' | 'future',
        })
      } else if (appointment) {
        await updateAppointment(session.organizationId, appointment.id, {
          ...shared, serviceId: String(data.get('serviceId')), clientId: String(data.get('clientId')),
        })
      } else if (appointmentMode === 'series') {
        await createAppointmentSeries(session.organizationId, {
          ...shared, serviceId: String(data.get('serviceId')), clientId: String(data.get('clientId')),
          recurrence: {
            frequency: 'weekly', interval: Number(data.get('interval')),
            count: Number(data.get('count')), timezone: String(data.get('timezone')),
          },
        })
      } else {
        await createAppointment(session.organizationId, {
          ...shared, serviceId: String(data.get('serviceId')), clientId: String(data.get('clientId')),
        })
      }
      setMessage(appointment
        ? 'Agendamento alterado com sucesso.'
        : creatingClass
          ? 'Turma criada. Os alunos entram depois, cada um com o próprio plano.'
          : 'Agendamento criado com sucesso.')
      setAppointmentEditor(false); setAppointment(null); await load(String(data.get('startsAt') ?? ''))
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Não foi possível salvar o agendamento.')
    }
  }

  async function addParticipant(event: FormEvent<HTMLFormElement>, item: AppointmentRecord) {
    event.preventDefault()
    if (!session?.organizationId) return
    const clientId = String(new FormData(event.currentTarget).get('clientId'))
    try {
      await addAppointmentParticipant(session.organizationId, item.id, clientId)
      setMessage('Participante incluído na turma.'); await load()
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Não foi possível incluir.') }
  }

  async function markParticipant(
    item: AppointmentRecord, participantId: string,
    status: 'confirmed' | 'attended' | 'absent' | 'cancelled',
  ) {
    if (!session?.organizationId) return
    try {
      await updateAppointmentParticipantStatus(session.organizationId, item.id, participantId, status)
      setMessage(`Situação registrada: ${participantStates[status].toLowerCase()}.`); await load()
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Não foi possível alterar a situação.') }
  }

  async function removeAppointment(item: AppointmentRecord) {
    if (!session?.organizationId) return
    try {
      await cancelAppointment(session.organizationId, item.id)
      setMessage('Agendamento cancelado sem apagar o histórico.'); await load()
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Não foi possível cancelar.') }
  }

  function toggleWeekday(dayNumber: number) {
    setSelectedWeekdays((current) => (
      current.includes(dayNumber)
        ? current.filter((item) => item !== dayNumber)
        : [...current, dayNumber].sort((a, b) => a - b)
    ))
  }

  async function saveRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!session?.organizationId) return
    const data = new FormData(event.currentTarget)
    const kind = String(data.get('kind')) as AvailabilityKind
    const weekly = kind === 'working_hours' || kind === 'break'
    const parseIsoDate = (val: FormDataEntryValue | null) => {
      if (!val) return null
      const parsed = new Date(String(val))
      return isNaN(parsed.getTime()) ? null : parsed.toISOString()
    }
    const rawAttendanceMode = String(data.get('attendanceMode') || '')
    const attendanceMode = kind === 'working_hours' && rawAttendanceMode
      ? (rawAttendanceMode as AttendanceMode) : null
    const modalityId = kind === 'working_hours' ? (String(data.get('modalityId') || '') || null) : null
    const serviceId = kind === 'working_hours' ? (String(data.get('serviceId') || '') || null) : null
    const clientLimit = kind === 'working_hours'
      ? (attendanceMode === 'individual' ? 1 : Number(data.get('clientLimit')))
      : null

    const baseInput = {
      active: rule?.active ?? true, kind, label: String(data.get('label') || '') || null,
      professionalId: String(data.get('professionalId')), unitId: String(data.get('unitId')),
      timezone: String(data.get('timezone')),
      weekday: weekly ? Number(data.get('weekday')) : null,
      localStartTime: weekly ? clock(String(data.get('localStartTime') ?? '')) : null,
      localEndTime: weekly ? clock(String(data.get('localEndTime') ?? '')) : null,
      startsAt: weekly ? null : parseIsoDate(data.get('startsAt')),
      endsAt: weekly ? null : parseIsoDate(data.get('endsAt')),
      clientLimit,
      modalityId,
      serviceId,
      attendanceMode,
    }
    setError(null)
    try {
      if (rule) {
        await updateAvailability(session.organizationId, rule.id, baseInput)
      } else if (weekly) {
        const targetDays = selectedWeekdays.length > 0 ? selectedWeekdays : [Number(data.get('weekday') || 1)]
        if (targetDays.length === 0) {
          throw new Error('Selecione ao menos um dia da semana.')
        }
        const periods = kind === 'working_hours'
          ? [
              { start: baseInput.localStartTime, end: baseInput.localEndTime },
              ...extraPeriods.map((period) => ({ start: clock(period.start), end: clock(period.end) })),
            ]
          : [{ start: baseInput.localStartTime, end: baseInput.localEndTime }]
        for (const day of targetDays) {
          for (const period of periods) {
            await createAvailability(session.organizationId, {
              ...baseInput,
              weekday: day,
              localStartTime: period.start,
              localEndTime: period.end,
              label: periods.length > 1 ? `${baseInput.label ?? 'Expediente'} ${period.start}–${period.end}` : baseInput.label,
            })
          }
        }
      } else {
        await createAvailability(session.organizationId, baseInput)
      }
      setMessage(rule ? 'Disponibilidade alterada com sucesso.' : 'Disponibilidade cadastrada com sucesso.')
      setRuleEditor(false); setRule(null); setExtraPeriods([]); await load()
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Não foi possível salvar a regra.') }
  }

  async function toggleRule(item: AvailabilityRule) {
    if (!session?.organizationId) return
    setError(null)
    try {
      await updateAvailability(session.organizationId, item.id, toAvailabilityInput(item, !item.active))
      setMessage(`Regra ${item.active ? 'inativada' : 'ativada'} com sucesso.`); await load()
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Não foi possível alterar a regra.') }
  }

  const creatingAppointment = appointmentEditor && !appointment
  const creatingRule = ruleEditor && !rule
  function toggleGridWeekday(dayNumber: number) {
    setGridWeekdays((current) => (
      current.includes(dayNumber)
        ? current.filter((item) => item !== dayNumber)
        : [...current, dayNumber].sort((a, b) => a - b)
    ))
  }

  async function saveGrid(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!session?.organizationId) return
    const data = new FormData(event.currentTarget)
    setError(null)
    if (gridWeekdays.length === 0) {
      setError('Selecione ao menos um dia da semana para a grade.')
      return
    }
    try {
      const created = await createScheduleGrid(session.organizationId, {
        name: String(data.get('name') ?? ''),
        professionalId: String(data.get('professionalId')),
        unitId: String(data.get('unitId')),
        modalityId: String(data.get('modalityId') || ''),
        weekday: gridWeekdays[0],
        weekdays: gridWeekdays,
        localStartTime: clock(String(data.get('localStartTime') ?? '')) ?? '',
        durationMinutes: Number(data.get('durationMinutes')),
        capacity: Number(data.get('capacity')),
        occurrenceCount: Number(data.get('occurrenceCount')),
        startsOn: String(data.get('startsOn')),
        timezone: 'America/Sao_Paulo',
        purpose: (String(data.get('purpose') || 'regular') as ScheduleGridPurpose),
      })
      const gridsCount = created.gridsCreated ?? gridWeekdays.length
      setMessage(gridsCount > 1
        ? `${gridsCount} grades criadas. ${created.appointmentsCreated} turmas vazias foram disponibilizadas na agenda.`
        : `Grade criada. ${created.appointmentsCreated} turmas vazias foram disponibilizadas na agenda.`)
      setGridEditor(false)
      await load(String(data.get('startsOn') ?? ''))
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Não foi possível criar a grade.')
    }
  }

  function selectAppointmentMode(mode: AppointmentEditorMode) {
    setError(null)
    setRuleEditor(false)
    setRule(null)
    setGridEditor(false)
    setIncludeParticipants(false)
    setResourceUnitId('')
    setResourceRoomId('')
    setSelectedProfessionalId('')
    setSelectedServiceId('')
    setSelectedModalityId('')
    setSelectedStartsAt(preferredDate ? `${preferredDate}T10:00` : '')
    setSelectedEnrollClassId('')
    if (creatingAppointment && appointmentMode === mode) {
      setAppointmentEditor(false)
      return
    }
    setAppointment(null)
    setAppointmentMode(mode)
    setAppointmentEditor(true)
  }
  function selectGrid() {
    setError(null)
    setAppointmentEditor(false)
    setAppointment(null)
    setRuleEditor(false)
    setRule(null)
    setGridWeekdays([1])
    setGridEditor((open) => !open)
  }
  function selectAvailability() {
    setError(null)
    setAppointmentEditor(false)
    setAppointment(null)
    setGridEditor(false)
    setExtraPeriods([])
    if (creatingRule) {
      setRuleEditor(false)
      return
    }
    setRule(null)
    setRuleKind('working_hours')
    setSelectedWeekdays([1])
    setRuleAttendanceMode('')
    setRuleClientLimit(1)
    setRuleEditor(true)
  }

  if (!canRead) return null
  if (loading) return <LoadingState title="Carregando agenda operacional…" />
  if (!schedule || !availability) return error ? <ErrorState compact title="Agenda indisponível" description={error} /> : null
  const weeklyRule = ruleKind === 'working_hours' || ruleKind === 'break'
  const visibleAppointments = schedule.appointments.filter(({ status }) => status !== 'cancelled')
  const selectableClients = appointmentMode === 'series' || appointment?.recurrence
    ? schedule.clients.filter(({ clientType }) => clientType === 'fixed') : schedule.clients
  const selectedEnrollClass = openClasses.find((item) => item.id === selectedEnrollClassId) ?? null
  const enrollEligibleClients = selectedEnrollClass
    ? schedule.clients.filter((client) => !selectedEnrollClass.participants.some(
        (participant) => participant.client.id === client.id && ['booked', 'confirmed', 'attended'].includes(participant.status),
      ))
    : schedule.clients

  return <section className="schedule-operations" aria-labelledby="schedule-operations-title">
    <header>
      <div>
        <span>Dados em tempo real</span>
        <h2 id="schedule-operations-title">Agenda operacional</h2>
        <p>Configure expedientes por dia/serviço, turmas avulsas ou recorrentes (grades) e agendamentos individuais sem precisar criar turma.</p>
      </div>
      {canManage && <div>
        <Button type="button" variant="secondary" aria-pressed={creatingAppointment && appointmentMode === 'individual'} onClick={() => selectAppointmentMode('individual')}>Novo individual</Button>
        <Button type="button" variant="secondary" aria-pressed={creatingAppointment && appointmentMode === 'enroll'} onClick={() => selectAppointmentMode('enroll')}>Vincular a turma</Button>
        <Button type="button" variant="secondary" aria-pressed={creatingAppointment && appointmentMode === 'class'} onClick={() => selectAppointmentMode('class')}>Nova turma</Button>
        <Button type="button" variant="secondary" aria-pressed={creatingAppointment && appointmentMode === 'series'} onClick={() => selectAppointmentMode('series')}>Nova série</Button>
        <Button type="button" variant="secondary" aria-pressed={gridEditor} onClick={selectGrid}>Nova grade</Button>
        {canManageAvailability && <Button type="button" variant="secondary" aria-pressed={creatingRule} onClick={selectAvailability}>Disponibilidade</Button>}
      </div>}
    </header>
    {message && <p className="schedule-operations__message" role="status">{message}</p>}
    {error && <ErrorState compact title="Não foi possível concluir" description={error} />}

    {appointmentEditor && <Card
      title={
        appointment
          ? 'Alterar agendamento'
          : appointmentMode === 'enroll'
            ? 'Vincular paciente a uma turma existente'
            : appointmentMode === 'class'
              ? 'Nova turma'
              : appointmentMode === 'series'
                ? 'Nova série semanal'
                : 'Novo agendamento individual'
      }
      description={
        appointmentMode === 'enroll'
          ? 'Escolha uma turma com vagas abertas e selecione o paciente. Profissional, modalidade e vagas aparecem abaixo.'
          : appointmentMode === 'class' && !appointment
            ? 'Cria uma turma avulsa para a data escolhida. Para turmas recorrentes toda semana, use "Nova grade".'
            : appointmentMode === 'series' && !appointment
              ? 'Agenda sessões individuais recorrentes para um único cliente fixo.'
              : 'Atendimento individual para 1 paciente, sem necessidade de criar turma. O término é calculado pela duração do serviço.'
      }
    >
      <form key={`${appointment?.id ?? 'new'}-${appointmentMode}`} className="schedule-form" onSubmit={saveAppointment}>
        {appointmentMode === 'enroll' ? (
          <>
            <label>Turma com vagas abertas
              <select
                name="enrollClassId"
                required
                value={selectedEnrollClassId}
                onChange={(event) => setSelectedEnrollClassId(event.target.value)}
              >
                <option value="" disabled>Selecione uma turma</option>
                {openClasses.map((item) => {
                  const free = Math.max(item.capacity - item.occupancy, 0)
                  const title = item.grid ? `${item.grid.name} (${item.service.name})` : item.service.name
                  return (
                    <option key={item.id} value={item.id}>
                      {new Date(item.startsAt).toLocaleString('pt-BR')} · {title} · {item.professional.displayName} · {free} {free === 1 ? 'vaga' : 'vagas'}
                    </option>
                  )
                })}
              </select>
              {openClasses.length === 0 && <small>Nenhuma turma com vagas abertas no período carregado. Crie uma em "Nova turma" ou "Nova grade".</small>}
            </label>
            <label>Paciente
              <select name="enrollClientId" required defaultValue="">
                <option value="" disabled>Selecione</option>
                {enrollEligibleClients.map((item) => <option key={item.id} value={item.id}>{item.fullName}</option>)}
              </select>
            </label>
            {selectedEnrollClass && (
              <div className="booking-context">
                <h3>Resumo da turma selecionada</h3>
                <dl>
                  <div><dt>Turma / Modalidade</dt><dd>{selectedEnrollClass.grid ? `${selectedEnrollClass.grid.name} · ${selectedEnrollClass.service.name}` : selectedEnrollClass.service.name}</dd></div>
                  <div><dt>Profissional</dt><dd>{selectedEnrollClass.professional.displayName}</dd></div>
                  <div><dt>Horário</dt><dd>{new Date(selectedEnrollClass.startsAt).toLocaleString('pt-BR')}</dd></div>
                  <div><dt>Vagas</dt><dd>{selectedEnrollClass.occupancy}/{selectedEnrollClass.capacity} ocupadas · {Math.max(selectedEnrollClass.capacity - selectedEnrollClass.occupancy, 0)} livres</dd></div>
                </dl>
              </div>
            )}
            <div><Button type="submit" disabled={openClasses.length === 0}>Vincular paciente</Button><Button type="button" variant="secondary" onClick={() => setAppointmentEditor(false)}>Fechar</Button></div>
          </>
        ) : (
          <>
            {appointmentMode === 'class' && !appointment ? <div><label><input type="checkbox" checked={includeParticipants} onChange={(event) => setIncludeParticipants(event.target.checked)} /> Incluir pacientes agora</label>{includeParticipants && <label>Pacientes<select name="clientIds" multiple>{schedule.clients.map((item) => <option key={item.id} value={item.id}>{item.fullName}</option>)}</select></label>}<small>Deixe sem pacientes para reservar a turma com antecedência.</small></div> : <label>Cliente<select name="clientId" required defaultValue={appointment?.client?.id ?? ''}><option value="" disabled>Selecione</option>{selectableClients.map((item) => <option key={item.id} value={item.id}>{item.fullName}</option>)}</select></label>}
            <label>Profissional<select name="professionalId" required value={selectedProfessionalId || (appointment?.professional.id ?? '')} onChange={(event) => setSelectedProfessionalId(event.target.value)}><option value="" disabled>Selecione</option>{schedule.professionals.map((item) => <option key={item.id} value={item.id}>{item.displayName}</option>)}</select></label>
            <label>Unidade<select name="unitId" required value={resourceUnitId} onChange={(event) => { setResourceUnitId(event.target.value); setResourceRoomId('') }}><option value="" disabled>Selecione</option>{schedule.units.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            {appointmentMode === 'class' && !appointment ? <label>Modalidade<select name="modalityId" required value={selectedModalityId} onChange={(event) => setSelectedModalityId(event.target.value)}><option value="" disabled>Selecione</option>{(schedule.modalities ?? []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select><small>Pilates e Fisioterapia, por exemplo. Os planos e pacotes dos alunos não são escolhidos aqui.</small></label> : <label>Serviço<select name="serviceId" required value={selectedServiceId || (appointment?.service.id ?? '')} onChange={(event) => setSelectedServiceId(event.target.value)}><option value="" disabled>Selecione</option>{schedule.services.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.durationMinutes} min</option>)}</select></label>}
            {appointmentMode === 'class' && !appointment && <label>Duração em minutos<input name="durationMinutes" type="number" required min={5} max={1440} defaultValue={50} /><small>O término da turma usa esta duração.</small></label>}
            <label>Sala<select name="roomId" value={resourceRoomId} onChange={(event) => setResourceRoomId(event.target.value)}><option value="">Sem sala</option>{(resourceUnitId ? schedule.rooms.filter((item) => item.unitId === resourceUnitId) : []).map((item) => <option key={item.id} value={item.id}>{item.name}{item.capacity ? ` · até ${item.capacity} alunos` : ''}</option>)}</select>{!resourceUnitId && <small>Escolha a unidade para listar as salas dela.</small>}</label>
            <fieldset className="schedule-equipment"><legend>Aparelhos</legend><small>A quantidade reserva o estoque neste horário. Ela não muda a capacidade de alunos. O salvamento só é recusado se a quantidade pedida for maior que a disponível na unidade, já descontando outros horários sobrepostos.</small>{!resourceUnitId ? <small>Escolha a unidade para listar os aparelhos dela.</small> : schedule.equipment.filter((item) => item.unitId === resourceUnitId).length === 0 ? <small>Nenhum aparelho ativo nesta unidade.</small> : schedule.equipment.filter((item) => item.unitId === resourceUnitId).map((item) => { const selected = appointment?.equipment.find(({ id }) => id === item.id); return <div key={item.id}><label><input type="checkbox" name="equipmentIds" value={item.id} defaultChecked={Boolean(selected)} /> {item.name}</label><input aria-label={`Quantidade de ${item.name}`} name={`equipmentQuantity:${item.id}`} type="number" min="1" max={item.quantity} defaultValue={selected?.quantity ?? 1} /></div> })}</fieldset>
            <label>Início<input name="startsAt" type="datetime-local" required value={selectedStartsAt || (appointment ? localValue(appointment.startsAt) : (preferredDate ? `${preferredDate}T10:00` : ''))} onChange={(event) => setSelectedStartsAt(event.target.value)} /></label>
            {appointmentMode === 'class' && !appointment && <label>Capacidade de alunos<input name="capacity" type="number" min="2" max="10000" required value={selectedClassCapacity} onChange={(event) => setSelectedClassCapacity(Number(event.target.value))} /><small>É o número de alunos da turma, independente dos aparelhos. O limite efetivo é o menor entre este valor, a capacidade da sala e o limite de clientes do expediente do profissional. A turma pode ficar vazia.</small></label>}
            {appointmentMode === 'series' && !appointment && <><label>Intervalo em semanas<input name="interval" type="number" min="1" max="52" required defaultValue="1" /></label><label>Ocorrências<input name="count" type="number" min="2" max="104" required defaultValue="4" /></label><label>Fuso IANA<input name="timezone" required defaultValue="America/Sao_Paulo" /></label></>}
            {appointment?.recurrence && <label>Aplicar alteração<select name="scope" defaultValue="single"><option value="single">Somente esta ocorrência</option><option value="future">Esta e as futuras</option></select></label>}

            {bookingContext && (bookingContext.pro || bookingContext.service || bookingContext.modality) && (
              <div className="booking-context" aria-live="polite">
                <h3>Resumo do horário selecionado</h3>
                <dl>
                  <div><dt>Profissional</dt><dd>{bookingContext.pro?.displayName ?? 'Não selecionado'}</dd></div>
                  <div>
                    <dt>{appointmentMode === 'class' ? 'Modalidade' : 'Serviço'}</dt>
                    <dd>
                      {(bookingContext.modality?.color || bookingContext.service?.color) && (
                        <i className="schedule-color-dot" style={{ backgroundColor: (bookingContext.modality?.color ?? bookingContext.service?.color) ?? undefined }} aria-hidden="true" />
                      )}
                      {appointmentMode === 'class'
                        ? (bookingContext.modality?.name ?? 'Não selecionada')
                        : (bookingContext.service?.name ?? 'Não selecionado')}
                    </dd>
                  </div>
                  <div>
                    <dt>Expediente no horário</dt>
                    <dd>
                      {!bookingContext.validDate || !bookingContext.pro
                        ? 'Informe profissional e horário'
                        : bookingContext.blockingRules.length > 0
                          ? `Bloqueado (${kinds[bookingContext.blockingRules[0].kind]})`
                          : bookingContext.matchingRules.length > 0
                            ? bookingContext.matchingRules.map((item) => `${item.serviceName ?? item.modalityName ?? 'Livre'} · até ${item.clientLimit ?? 1} pac.`).join(' / ')
                            : 'Fora do expediente cadastrado'}
                    </dd>
                  </div>
                </dl>
                {bookingContext.blockingRules.length > 0 && (
                  <p className="booking-context__warning">Atenção: existe um bloqueio ({kinds[bookingContext.blockingRules[0].kind]}) neste horário.</p>
                )}
                {bookingContext.validDate && bookingContext.pro && bookingContext.blockingRules.length === 0 && bookingContext.matchingRules.length === 0 && (
                  <p className="booking-context__warning">Atenção: este horário está fora do expediente ativo do profissional.</p>
                )}
                {bookingContext.sameSlotClasses.length > 0 && (
                  <p className="booking-context__hint">
                    Já existe turma aberta neste horário:{' '}
                    {bookingContext.sameSlotClasses.map((item) => {
                      const free = Math.max(item.capacity - item.occupancy, 0)
                      return `${item.grid?.name ?? item.service.name} (${free} ${free === 1 ? 'vaga livre' : 'vagas livres'})`
                    }).join(', ')}.{' '}
                    <button
                      type="button"
                      className="schedule-inline-action"
                      onClick={() => {
                        setAppointmentMode('enroll')
                        setSelectedEnrollClassId(bookingContext.sameSlotClasses[0].id)
                      }}
                    >
                      Vincular paciente a esta turma
                    </button>
                  </p>
                )}
              </div>
            )}

            <div><Button type="submit">Salvar agendamento</Button><Button type="button" variant="secondary" onClick={() => setAppointmentEditor(false)}>Fechar</Button></div>
          </>
        )}
      </form>
    </Card>}

    {gridEditor && <Card title="Nova grade de horários" description="Cria turmas coletivas recorrentes toda semana (ex.: Pilates às terças 08h com Profissional X, até 4 pacientes). Defina se a grade é para aulas regulares, reposições ou ambos."><form className="schedule-form" onSubmit={saveGrid}>
      <label>Nome<input name="name" required minLength={2} maxLength={120} placeholder="Ex.: Pilates Terça 08h ou Reposições" /></label>
      <label>Finalidade da grade
        <select name="purpose" defaultValue="regular">
          <option value="regular">Regular (turma semanal fixa)</option>
          <option value="replacement">Reposição de aulas</option>
          <option value="both">Regular e reposição</option>
        </select>
      </label>
      <label>Profissional da grade<select name="professionalId" required defaultValue=""><option value="" disabled>Selecione</option>{schedule.professionals.map((item) => <option key={item.id} value={item.id}>{item.displayName}</option>)}</select></label>
      <label>Unidade da grade<select name="unitId" required defaultValue=""><option value="" disabled>Selecione</option>{schedule.units.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>Modalidade<select name="modalityId" required defaultValue=""><option value="" disabled>Selecione</option>{(schedule.modalities ?? []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select><small>Uma turma de Pilates aceita qualquer plano ou pacote de Pilates.</small></label>
      <fieldset className="weekday-picker">
        <legend>Dias da semana da grade</legend>
        <div className="weekday-picker__shortcuts">
          <button type="button" onClick={() => setGridWeekdays([1, 2, 3, 4, 5])}>Seg a Sex</button>
          <button type="button" onClick={() => setGridWeekdays([1, 3, 5])}>Seg, Qua e Sex</button>
          <button type="button" onClick={() => setGridWeekdays([2, 4])}>Ter e Qui</button>
          <button type="button" onClick={() => setGridWeekdays([1, 2, 3, 4, 5, 6, 7])}>Todos os dias</button>
        </div>
        <div className="weekday-picker__options">
          {weekdays.slice(1).map((name, index) => {
            const dayNumber = index + 1
            const checked = gridWeekdays.includes(dayNumber)
            return (
              <label key={name} className={`weekday-picker__option${checked ? ' weekday-picker__option--selected' : ''}`}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleGridWeekday(dayNumber)}
                />
                <span>{name}</span>
              </label>
            )
          })}
        </div>
        <small>Selecione um ou mais dias para replicar esta mesma grade automaticamente no horário informado.</small>
      </fieldset>
      <label>Horário da turma<input name="localStartTime" type="time" required defaultValue="08:00" /></label>
      <label>Duração em minutos<input name="durationMinutes" type="number" required min={5} max={1440} defaultValue={50} /></label>
      <label>Capacidade da turma<input name="capacity" type="number" required min={2} max={10000} defaultValue={4} /></label>
      <label>Quantidade de semanas<input name="occurrenceCount" type="number" required min={1} max={104} defaultValue={8} /></label>
      <label>Primeira data<input name="startsOn" type="date" required defaultValue={preferredDate ?? ''} /></label>
      <div><Button type="submit">Criar grade e turmas</Button><Button type="button" variant="secondary" onClick={() => setGridEditor(false)}>Fechar</Button></div>
    </form></Card>}

    {grids.length > 0 && <Card title="Grades de horário" description="Cada grade gera turmas recorrentes semanais com profissional, modalidade, finalidade e capacidade."><ul className="schedule-list">{grids.map((item) => <li key={item.id}><div><strong>{item.color && <i className="schedule-color-dot" style={{ backgroundColor: item.color }} aria-hidden="true" />}{item.name} {item.purpose && <StatusBadge tone="neutral">{purposeLabels[item.purpose]}</StatusBadge>}</strong><span>{weekdays[item.weekday]}, {item.localStartTime} · {item.durationMinutes} min · {item.professionalName}</span><small>Capacidade {item.capacity} · {item.occurrenceCount} turmas · {item.modalityName ? `Modalidade: ${item.modalityName}` : `Serviços: ${item.services.map((service) => service.name).join(', ')}`}</small></div></li>)}</ul></Card>}

    {visibleAppointments.some((item) => (item.waitlist?.length ?? 0) > 0) && <Card title="Filas de interesse" description="A ordem é preservada e somente uma vaga é oferecida por turma."><ul className="schedule-list">{visibleAppointments.flatMap((item) => (item.waitlist ?? []).map((entry) => <li key={entry.id}><div><strong>{item.service.name} · {entry.position}º</strong><span>{entry.client.fullName}</span><small>{entry.status === 'offered' ? `Oferta ativa até ${new Date(entry.offer!.expiresAt).toLocaleString('pt-BR')}` : 'Aguardando uma vaga'}</small></div></li>))}</ul></Card>}

    {canManageAvailability && ruleEditor && <Card title={rule ? 'Alterar disponibilidade' : 'Nova disponibilidade'} description="Expedientes e intervalos podem ser replicados para vários dias da semana; férias e indisponibilidades usam datas."><form key={rule?.id ?? 'new-rule'} className="schedule-form" onSubmit={saveRule}>
      <label>Tipo<select name="kind" value={ruleKind} onChange={(event) => setRuleKind(event.target.value as AvailabilityKind)}>{Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Profissional<select name="professionalId" required defaultValue={rule?.professionalId ?? ''}><option value="" disabled>Selecione</option>{availability.professionals.map((item) => <option key={item.id} value={item.id}>{item.displayName}</option>)}</select></label>
      <label>Unidade<select name="unitId" required defaultValue={rule?.unitId ?? ''}><option value="" disabled>Selecione</option>{availability.units.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>Descrição<input name="label" minLength={2} maxLength={120} defaultValue={rule?.label ?? ''} placeholder="Ex.: Pilates Manhã ou Osteopatia" /></label><input name="timezone" type="hidden" value={rule?.timezone ?? 'America/Sao_Paulo'} readOnly />
      {weeklyRule ? <>
        {rule ? (
          <label>Dia<select name="weekday" defaultValue={rule?.weekday ?? 1}>{weekdays.slice(1).map((name, index) => <option key={name} value={index + 1}>{name}</option>)}</select></label>
        ) : (
          <fieldset className="weekday-picker">
            <legend>Dias da semana</legend>
            <div className="weekday-picker__shortcuts">
              <button type="button" onClick={() => setSelectedWeekdays([1, 2, 3, 4, 5])}>Seg a Sex</button>
              <button type="button" onClick={() => setSelectedWeekdays([1, 2, 3, 4, 5, 6, 7])}>Todos os dias</button>
            </div>
            <div className="weekday-picker__options">
              {weekdays.slice(1).map((name, index) => {
                const dayNumber = index + 1
                const checked = selectedWeekdays.includes(dayNumber)
                return (
                  <label key={name} className={`weekday-picker__option${checked ? ' weekday-picker__option--selected' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleWeekday(dayNumber)}
                    />
                    <span>{name}</span>
                  </label>
                )
              })}
            </div>
            <small>Selecione um ou mais dias para replicar este mesmo expediente automaticamente.</small>
          </fieldset>
        )}
        <label>Início<input name="localStartTime" type="time" defaultValue={rule?.localStartTime?.slice(0, 5) ?? '08:00'} /></label>
        <label>Fim<input name="localEndTime" type="time" defaultValue={rule?.localEndTime?.slice(0, 5) ?? '18:00'} /></label>
        {ruleKind === 'working_hours' && <>
          <label>Formato de atendimento
            <select
              name="attendanceMode"
              value={ruleAttendanceMode}
              onChange={(event) => {
                const next = event.target.value as AttendanceMode | ''
                setRuleAttendanceMode(next)
                if (next === 'individual') setRuleClientLimit(1)
                else if (next === 'collective' && ruleClientLimit < 2) setRuleClientLimit(4)
              }}
            >
              <option value="">Qualquer (individual ou coletivo)</option>
              <option value="individual">Individual (1 paciente)</option>
              <option value="collective">Coletivo (turma)</option>
            </select>
          </label>
          <label>Limite de clientes
            <input
              name="clientLimit"
              type="number"
              required
              min={ruleAttendanceMode === 'collective' ? 2 : 1}
              max={ruleAttendanceMode === 'individual' ? 1 : 10000}
              value={ruleAttendanceMode === 'individual' ? 1 : ruleClientLimit}
              onChange={(event) => setRuleClientLimit(Number(event.target.value))}
            />
          </label>
          <label>Modalidade exclusiva (opcional)
            <select name="modalityId" defaultValue={rule?.modalityId ?? ''}>
              <option value="">Qualquer modalidade</option>
              {(availability.modalities ?? []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <label>Serviço exclusivo (opcional)
            <select name="serviceId" defaultValue={rule?.serviceId ?? ''}>
              <option value="">Qualquer serviço</option>
              {availability.services.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
        </>}
      </> : <><label>Início<input name="startsAt" type="datetime-local" defaultValue={rule?.startsAt ? localValue(rule.startsAt) : ''} /></label><label>Fim<input name="endsAt" type="datetime-local" defaultValue={rule?.endsAt ? localValue(rule.endsAt) : ''} /></label></>}
      {!rule && weeklyRule && ruleKind === 'working_hours' && <div>{extraPeriods.map((period, index) => <div key={index}><label>Início do período {index + 2}<input type="time" value={period.start} onChange={(event) => setExtraPeriods((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, start: event.target.value } : item))} /></label><label>Fim do período {index + 2}<input type="time" value={period.end} onChange={(event) => setExtraPeriods((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, end: event.target.value } : item))} /></label><Button type="button" variant="secondary" onClick={() => setExtraPeriods((current) => current.filter((_, itemIndex) => itemIndex !== index))}>Remover período</Button></div>)}<Button type="button" variant="secondary" onClick={() => setExtraPeriods((current) => [...current, { start: '18:00', end: '22:00' }])}>Adicionar período no mesmo dia</Button><small>Use dois períodos para tarde e noite, por exemplo 13:00–18:00 e 18:00–22:00.</small></div>}
      <div><Button type="submit">Salvar disponibilidade</Button><Button type="button" variant="secondary" onClick={() => { setRuleEditor(false); setExtraPeriods([]) }}>Fechar</Button></div>
    </form></Card>}

    <div className={`schedule-operations__grid${isAdmin ? '' : ' schedule-operations__grid--single'}`}><Card title="Agendamentos, turmas e séries" description="Recursos, capacidade e estados são validados de forma atômica.">{visibleAppointments.length === 0 ? <EmptyState title="Nenhum agendamento no período" description="Crie um atendimento, uma turma ou uma série semanal." /> : <ul className="schedule-list">{visibleAppointments.map((item) => <li key={item.id}><div><strong>{item.service.color && <i className="schedule-color-dot" style={{ backgroundColor: item.service.color }} aria-hidden="true" />}{item.grid ? `${item.grid.name} (${item.service.name})` : item.service.name} <StatusBadge tone={item.status === 'completed' ? 'success' : 'neutral'}>{item.status === 'completed' ? 'Concluído' : 'Agendado'}</StatusBadge> {item.appointmentType === 'class' && <StatusBadge tone={item.occupancy >= item.capacity ? 'warning' : 'success'}>Capacidade {item.capacity} · Reservados {item.occupancy} · Disponíveis {Math.max(item.capacity - item.occupancy, 0)}</StatusBadge>} {item.grid?.purpose && <StatusBadge tone="neutral">{purposeLabels[item.grid.purpose]}</StatusBadge>} {item.recurrence && <StatusBadge tone="neutral">Série · {item.recurrence.occurrenceIndex + 1}/{item.recurrence.count}</StatusBadge>}</strong><span>{new Date(item.startsAt).toLocaleString('pt-BR')} · {item.appointmentType === 'class' ? `${item.occupancy} participantes` : item.client?.fullName}</span><small>{item.professional.displayName} · {item.unit.name}{item.room ? ` · ${item.room.name}` : ''}{item.equipment.length ? ` · ${item.equipment.map(({ name, quantity }) => `${quantity}× ${name}`).join(', ')}` : ''}</small><div>{item.participants.map((participant) => <span key={participant.id}>{participant.client.fullName} · {participantStates[participant.status]} {canManage && item.status === 'scheduled' && (participant.status === 'booked' || participant.status === 'confirmed') && <>{participant.status === 'booked' && <button type="button" className="schedule-inline-action" onClick={() => void markParticipant(item, participant.id, 'confirmed')}>confirmar</button>}<button type="button" className="schedule-inline-action" onClick={() => void markParticipant(item, participant.id, 'attended')}>presente</button><button type="button" className="schedule-inline-action" onClick={() => void markParticipant(item, participant.id, 'absent')}>falta</button><button type="button" className="schedule-inline-action" onClick={() => void markParticipant(item, participant.id, 'cancelled')}>cancelar</button></>}{participant.status === 'attended' && <button type="button" className="schedule-inline-action" title="Lançar recebimento no Financeiro" onClick={() => { sessionStorage.setItem('prefill_receivable', JSON.stringify({ clientId: participant.client.id, description: `${item.service.name} · ${participant.client.fullName}` })); window.location.hash = 'finance' }}>cobrar / nota</button>}</span>)}{item.appointmentType === 'class' && canManage && item.status === 'scheduled' && item.occupancy < item.capacity && <form className="schedule-participant-form" onSubmit={(event) => void addParticipant(event, item)}><select name="clientId" required defaultValue=""><option value="" disabled>Adicionar cliente</option>{schedule.clients.filter((client) => !item.participants.some((participant) => participant.client.id === client.id && ['booked', 'confirmed', 'attended'].includes(participant.status))).map((client) => <option key={client.id} value={client.id}>{client.fullName}</option>)}</select><Button type="submit" variant="secondary">Incluir</Button></form>}</div></div>{canManage && item.status === 'scheduled' && <div>{item.appointmentType !== 'class' && <Button type="button" variant="secondary" onClick={() => { setAppointmentMode(item.recurrence ? 'series' : 'individual'); setAppointment(item); setSelectedProfessionalId(item.professional.id); setResourceUnitId(item.unit.id); setResourceRoomId(item.room?.id ?? ''); setSelectedServiceId(item.service.id ?? ''); setSelectedStartsAt(localValue(item.startsAt)); setAppointmentEditor(true) }}>Alterar</Button>}<Button type="button" variant="secondary" onClick={() => void removeAppointment(item)}>Cancelar</Button></div>}</li>)}</ul>}</Card>
      {isAdmin && <Card title="Disponibilidade e bloqueios" description="Férias, pausas e indisponibilidades têm precedência.">{availability.rules.length === 0 ? <EmptyState title="Nenhum expediente cadastrado" description="Cadastre um horário profissional antes de agendar." /> : <ul className="schedule-list">{availability.rules.map((item) => <li key={item.id}><div><strong>{item.color && <i className="schedule-color-dot" style={{ backgroundColor: item.color }} aria-hidden="true" />}{kinds[item.kind]} <StatusBadge tone={item.active ? 'success' : 'neutral'}>{item.active ? 'Ativa' : 'Inativa'}</StatusBadge>{item.attendanceMode && item.attendanceMode !== 'any' && <StatusBadge tone="neutral">{attendanceModeLabels[item.attendanceMode]}</StatusBadge>}</strong><span>{item.label ?? item.professionalName}{(item.serviceName || item.modalityName) ? ` · ${item.serviceName ?? item.modalityName}` : ''}</span><small>{item.weekday ? `${weekdays[item.weekday]}, ${item.localStartTime?.slice(0, 5)}–${item.localEndTime?.slice(0, 5)}` : `${new Date(item.startsAt!).toLocaleString('pt-BR')}–${new Date(item.endsAt!).toLocaleString('pt-BR')}`} · {item.professionalName} · {item.unitName}{item.kind === 'working_hours' && item.clientLimit ? ` · até ${item.clientLimit} ${item.clientLimit === 1 ? 'cliente' : 'clientes'}` : ''}</small></div>{canManageAvailability && <div><Button type="button" variant="secondary" onClick={() => { setRule(item); setRuleKind(item.kind); setRuleAttendanceMode(item.attendanceMode ?? ''); setRuleClientLimit(item.clientLimit ?? 1); setRuleEditor(true) }}>Editar</Button><Button type="button" variant="secondary" onClick={() => void toggleRule(item)}>{item.active ? 'Inativar' : 'Ativar'}</Button></div>}</li>)}</ul>}</Card>}</div>
  </section>
}
