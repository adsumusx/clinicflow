import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useAuth } from '@/features/auth'
import {
  addAppointmentParticipant,
  type AppointmentRecord,
  type AvailabilityRule,
  type ScheduleGridPurpose,
  type ScheduleOption,
} from '@/features/schedule'
import { EmptyState, Icon } from '@/shared/ui'
import { ScheduleOperations, type BookingPrefill, type ScheduleSnapshot } from './ScheduleOperations'
import './AgendaPage.css'

interface AgendaDay {
  weekday: string
  isoWeekday: number
  day: number
  iso: string
  fullLabel: string
  today?: boolean
}

type ClassDetails = {
  appointmentId: string
  professional: string
  durationMinutes: number
  capacity: number
  reserved: number
  available: number
  gridName: string | null
  gridPurpose: ScheduleGridPurpose | null
  canEnroll: boolean
  participantClientIds: string[]
}

type TimelineSlot =
  | {
      id: string
      time: string
      variant: 'completed'
      title: string
      professionalId: string
      professionalName: string
      color: string | null
    }
  | {
      id: string
      time: string
      variant: 'client'
      title: string
      place: string
      badge: string
      client: string
      initials: string
      note: string
      professionalId: string
      professionalName: string
      color: string | null
      classDetails?: ClassDetails
    }
  | {
      id: string
      time: string
      endTime: string
      variant: 'availability'
      title: string
      professionalId: string
      professionalName: string
      unitId: string
      unitName: string
      serviceId: string | null
      modalityId: string | null
      attendanceMode: 'individual' | 'collective' | 'any' | null
      clientLimit: number
      color: string | null
    }

const weekdayShort = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb']
const weekdayLong = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado']
const monthLong = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
const purposeLabels: Record<ScheduleGridPurpose, string> = {
  regular: 'Regular',
  replacement: 'Reposição',
  both: 'Regular e reposição',
}

function parseIso(iso: string) {
  const [year, month, day] = iso.split('-').map(Number)
  return new Date(year, month - 1, day)
}

function formatIso(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function addDays(iso: string, amount: number) {
  const date = parseIso(iso)
  date.setDate(date.getDate() + amount)
  return formatIso(date)
}

function mondayOf(iso: string) {
  const date = parseIso(iso)
  const delta = date.getDay() === 0 ? -6 : 1 - date.getDay()
  return addDays(iso, delta)
}

function localDay(value: string) {
  return formatIso(new Date(value))
}

function localClock(value: string) {
  const date = new Date(value)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function todayIso() {
  return formatIso(new Date())
}

function buildDay(iso: string, current = todayIso()): AgendaDay {
  const date = parseIso(iso)
  const day = date.getDate()
  const month = monthLong[date.getMonth()]
  const jsDay = date.getDay()
  return {
    weekday: weekdayShort[jsDay],
    isoWeekday: jsDay === 0 ? 7 : jsDay,
    day,
    iso,
    fullLabel: `${weekdayLong[jsDay]}, ${day} de ${month}`,
    today: iso === current,
  }
}

function weekOf(mondayIso: string) {
  return [0, 1, 2, 3, 4, 5, 6].map((offset) => buildDay(addDays(mondayIso, offset)))
}

function weekTitle(days: AgendaDay[]) {
  const first = parseIso(days[0].iso)
  const last = parseIso(days[days.length - 1].iso)
  const firstMonth = monthLong[first.getMonth()]
  const lastMonth = monthLong[last.getMonth()]
  const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1)
  if (first.getMonth() === last.getMonth() && first.getFullYear() === last.getFullYear()) {
    return `${capitalize(lastMonth)} ${last.getFullYear()}`
  }
  if (first.getFullYear() === last.getFullYear()) {
    return `${capitalize(firstMonth)} — ${capitalize(lastMonth)} ${last.getFullYear()}`
  }
  return `${capitalize(firstMonth)} ${first.getFullYear()} — ${capitalize(lastMonth)} ${last.getFullYear()}`
}

function initials(name: string) {
  const letters = name.split(' ').filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? '')
  return letters.join('') || 'AG'
}

type AttendanceMark = 'confirmed' | 'available' | 'full' | 'done'

function attendanceMark(slot: Extract<TimelineSlot, { variant: 'completed' | 'client' }>): AttendanceMark {
  if (slot.variant === 'completed') return 'done'
  if (/lotado/i.test(slot.badge)) return 'full'
  if (/vaga/i.test(slot.badge)) return 'available'
  return 'confirmed'
}

function badgeClass(mark: AttendanceMark) {
  if (mark === 'full') return 'capacity-badge capacity-badge--full'
  if (mark === 'available') return 'capacity-badge capacity-badge--available'
  return 'capacity-badge'
}

function slotFromRecord(item: AppointmentRecord, canManage: boolean): Extract<TimelineSlot, { variant: 'completed' | 'client' }> {
  const time = localClock(item.startsAt)
  const color = item.service.color ?? null
  if (item.status === 'completed') {
    return {
      id: item.id,
      time,
      variant: 'completed',
      title: item.grid ? `${item.grid.name} · ${item.service.name}` : item.service.name,
      professionalId: item.professional.id,
      professionalName: item.professional.displayName,
      color,
    }
  }
  const place = item.room?.name ?? item.unit.name
  const durationMinutes = Math.max(1, Math.round((new Date(item.endsAt).getTime() - new Date(item.startsAt).getTime()) / 60_000))
  const full = item.appointmentType === 'class' && item.occupancy >= item.capacity
  const openSeats = Math.max(item.capacity - item.occupancy, 0)
  const badge = item.appointmentType === 'class'
    ? (full ? `Lotado (${item.occupancy}/${item.capacity})` : `${openSeats} ${openSeats === 1 ? 'vaga' : 'vagas'}`)
    : 'Confirmado'
  const activeParticipants = item.participants.filter((participant) => participant.status !== 'cancelled')
  const names = item.appointmentType === 'class'
    ? activeParticipants.map((participant) => participant.client.fullName)
    : [item.client?.fullName].filter((name): name is string => Boolean(name))
  const waiting = item.waitlist.filter((entry) => entry.status === 'queued' || entry.status === 'offered').length
  const isClass = item.appointmentType === 'class'
  return {
    id: item.id,
    time,
    variant: 'client',
    title: item.grid ? `${item.grid.name} (${item.service.name})` : item.service.name,
    place: `${place} · ${durationMinutes} min`,
    badge,
    client: names.join(', ') || (isClass ? 'Nenhum paciente reservado' : 'Sem cliente vinculado'),
    initials: initials(names[0] ?? item.professional.displayName),
    note: waiting > 0 ? `${waiting} na fila · ${item.professional.displayName}` : item.professional.displayName,
    professionalId: item.professional.id,
    professionalName: item.professional.displayName,
    color,
    classDetails: isClass ? {
      appointmentId: item.id,
      professional: item.professional.displayName,
      durationMinutes,
      capacity: item.capacity,
      reserved: item.occupancy,
      available: openSeats,
      gridName: item.grid?.name ?? null,
      gridPurpose: item.grid?.purpose ?? null,
      canEnroll: canManage && item.status === 'scheduled' && openSeats > 0,
      participantClientIds: activeParticipants.map((participant) => participant.client.id),
    } : undefined,
  }
}

function isRuleBlockedOnDay(rule: AvailabilityRule, day: AgendaDay, allRules: AvailabilityRule[]) {
  const dayStart = parseIso(day.iso)
  const dayEnd = new Date(dayStart.getFullYear(), dayStart.getMonth(), dayStart.getDate(), 23, 59, 59, 999)
  return allRules.some((other) => {
    if (!other.active || other.professionalId !== rule.professionalId || other.unitId !== rule.unitId) return false
    if (other.kind === 'vacation' || other.kind === 'unavailable') {
      if (!other.startsAt || !other.endsAt) return false
      const start = new Date(other.startsAt)
      const end = new Date(other.endsAt)
      return start <= dayStart && end >= dayEnd
    }
    return false
  })
}

function clockMinutes(hhmm: string) {
  const [hours, minutes] = hhmm.split(':').map(Number)
  return (hours || 0) * 60 + (minutes || 0)
}

function ruleHasOverlappingAppointment(
  rule: AvailabilityRule,
  dayAppointments: AppointmentRecord[],
) {
  const ruleStart = clockMinutes(rule.localStartTime?.slice(0, 5) ?? '08:00')
  const ruleEnd = clockMinutes(rule.localEndTime?.slice(0, 5) ?? '18:00')
  return dayAppointments.some((item) => {
    if (item.professional.id !== rule.professionalId || item.unit.id !== rule.unitId) return false
    const apptStart = clockMinutes(localClock(item.startsAt))
    const rawEnd = clockMinutes(localClock(item.endsAt))
    const apptEnd = rawEnd > apptStart ? rawEnd : 24 * 60
    return apptStart < ruleEnd && apptEnd > ruleStart
  })
}

function slotsFor(
  day: AgendaDay,
  operational: AppointmentRecord[],
  rules: AvailabilityRule[],
  professionalFilter: string,
  canManage: boolean,
  showAvailability: boolean,
): TimelineSlot[] {
  const filteredAppointments = operational
    .filter((item) => item.status !== 'cancelled' && localDay(item.startsAt) === day.iso)
    .filter((item) => !professionalFilter || item.professional.id === professionalFilter)

  const appointmentSlots: TimelineSlot[] = filteredAppointments.map((item) => slotFromRecord(item, canManage))

  const availabilitySlots: TimelineSlot[] = showAvailability
    ? rules
      .filter((rule) => rule.active && rule.kind === 'working_hours' && rule.weekday === day.isoWeekday)
      .filter((rule) => !professionalFilter || rule.professionalId === professionalFilter)
      .filter((rule) => !isRuleBlockedOnDay(rule, day, rules))
      .filter((rule) => !ruleHasOverlappingAppointment(rule, filteredAppointments))
      .map((rule) => {
        const startTime = rule.localStartTime?.slice(0, 5) ?? '08:00'
        const endTime = rule.localEndTime?.slice(0, 5) ?? '18:00'
        const title = rule.serviceName ?? rule.modalityName ?? rule.label ?? 'Horário disponível'
        return {
          id: `avail-${rule.id}`,
          time: startTime,
          endTime,
          variant: 'availability' as const,
          title,
          professionalId: rule.professionalId,
          professionalName: rule.professionalName,
          unitId: rule.unitId,
          unitName: rule.unitName,
          serviceId: rule.serviceId ?? null,
          modalityId: rule.modalityId ?? null,
          attendanceMode: rule.attendanceMode ?? null,
          clientLimit: rule.clientLimit ?? 1,
          color: rule.color ?? null,
        }
      })
    : []

  return [...appointmentSlots, ...availabilitySlots].sort(
    (left, right) =>
      left.time.localeCompare(right.time)
      || (left.variant === 'availability' ? 1 : 0) - (right.variant === 'availability' ? 1 : 0)
      || left.id.localeCompare(right.id),
  )
}

interface AgendaPageProps {
  openComposerRequest?: number
}

export function AgendaPage({ openComposerRequest = 0 }: AgendaPageProps) {
  const { session } = useAuth()
  const organization = session?.organizations.find((item) => item.id === session.organizationId)
  const isAdmin = organization?.roleCode === 'owner' || organization?.roleCode === 'admin'
  const currentDay = todayIso()
  const [weekMonday, setWeekMonday] = useState(() => mondayOf(currentDay))
  const [selectedIso, setSelectedIso] = useState(currentDay)
  const [composeRequest, setComposeRequest] = useState(openComposerRequest)
  const [bookingPrefill, setBookingPrefill] = useState<BookingPrefill | null>(null)
  const [refreshToken, setRefreshToken] = useState(0)
  const [professionalFilter, setProfessionalFilter] = useState('')
  const [viewMode, setViewMode] = useState<'timeline' | 'columns'>('timeline')
  const [showAvailability, setShowAvailability] = useState(true)
  const [enrollingId, setEnrollingId] = useState<string | null>(null)
  const [enrollClientId, setEnrollClientId] = useState('')
  const [enrollStatus, setEnrollStatus] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<ScheduleSnapshot>({
    appointments: [],
    rules: [],
    professionals: [],
    clients: [],
    services: [],
    modalities: [],
    canManage: false,
  })

  const weekDays = weekOf(weekMonday)
  const selectedDate = weekDays.find((date) => date.iso === selectedIso) ?? buildDay(selectedIso)
  const visibleSlots = useMemo(
    () => slotsFor(selectedDate, snapshot.appointments, snapshot.rules, professionalFilter, snapshot.canManage, isAdmin && showAvailability),
    [selectedDate, snapshot.appointments, snapshot.rules, professionalFilter, snapshot.canManage, isAdmin, showAvailability],
  )
  const hasWorkingHoursRules = useMemo(
    () => snapshot.rules.some((rule) => rule.active && rule.kind === 'working_hours'),
    [snapshot.rules],
  )
  const appointmentCount = visibleSlots.filter((slot) => slot.variant !== 'availability').length

  const colorLegend = useMemo(() => {
    const items = new Map<string, { name: string; color: string }>()
    for (const modality of snapshot.modalities) {
      if (modality.color && modality.name) {
        items.set(`m:${modality.id}`, { name: modality.name, color: modality.color })
      }
    }
    for (const service of snapshot.services) {
      if (service.color && service.name) {
        items.set(`s:${service.id}`, { name: service.name, color: service.color })
      }
    }
    return Array.from(items.values())
  }, [snapshot.modalities, snapshot.services])

  const columnsProfessionals: ScheduleOption[] = useMemo(() => {
    if (professionalFilter) {
      return snapshot.professionals.filter((pro) => pro.id === professionalFilter)
    }
    return snapshot.professionals
  }, [snapshot.professionals, professionalFilter])

  const handleScheduleSnapshot = useCallback((next: ScheduleSnapshot) => {
    setSnapshot(next)
  }, [])

  useEffect(() => {
    if (openComposerRequest > 0) setComposeRequest(openComposerRequest)
  }, [openComposerRequest])

  function showDate(iso: string) {
    setWeekMonday(mondayOf(iso))
    setSelectedIso(iso)
  }

  function shiftWeek(direction: -1 | 1) {
    const current = parseIso(selectedIso)
    const monday = parseIso(weekMonday)
    const offset = Math.round((current.getTime() - monday.getTime()) / 86_400_000)
    const nextMonday = addDays(weekMonday, direction * 7)
    setWeekMonday(nextMonday)
    setSelectedIso(addDays(nextMonday, Math.min(Math.max(offset, 0), 6)))
  }

  function openRealComposer(prefill: BookingPrefill | null = null) {
    setBookingPrefill(prefill)
    setComposeRequest((current) => current + 1)
    document.getElementById('schedule-operations-title')?.scrollIntoView({ block: 'start' })
  }

  async function handleQuickEnroll(appointmentId: string) {
    if (!session?.organizationId || !enrollClientId) return
    setEnrollStatus(null)
    try {
      await addAppointmentParticipant(session.organizationId, appointmentId, enrollClientId)
      setEnrollingId(null)
      setEnrollClientId('')
      setEnrollStatus('Paciente incluído na turma com sucesso.')
      setRefreshToken((value) => value + 1)
    } catch (requestError) {
      setEnrollStatus(requestError instanceof Error ? requestError.message : 'Não foi possível incluir o paciente na turma.')
    }
  }

  function renderSlot(slot: TimelineSlot): ReactNode {
    if (slot.variant === 'availability') {
      const modeLabel = slot.attendanceMode === 'individual'
        ? 'Individual · 1 paciente'
        : slot.attendanceMode === 'collective'
          ? `Coletivo · até ${slot.clientLimit} pacientes`
          : slot.clientLimit > 1
            ? `Até ${slot.clientLimit} pacientes`
            : 'Individual · 1 paciente'
      const cardStyle = slot.color
        ? { borderLeftColor: slot.color, backgroundColor: `${slot.color}14` }
        : undefined
      return (
        <article className="appointment-card appointment-card--availability" style={cardStyle}>
          <header>
            <div>
              <h2>
                <span
                  className="appointment-mark"
                  style={slot.color ? { backgroundColor: slot.color } : undefined}
                  aria-hidden="true"
                />
                {slot.title}
              </h2>
              <p>
                <Icon name="map-pin" /> Expediente · {slot.unitName} · {slot.time}–{slot.endTime} · {slot.professionalName}
              </p>
            </div>
            <span className="capacity-badge capacity-badge--available">Expediente livre · {modeLabel}</span>
          </header>
          {snapshot.canManage && (
            <div className="availability-slot__actions">
              <button
                type="button"
                className="availability-slot__cta"
                onClick={() => openRealComposer({
                  mode: slot.attendanceMode === 'collective' ? 'class' : 'individual',
                  date: selectedDate.iso,
                  time: slot.time,
                  professionalId: slot.professionalId,
                  unitId: slot.unitId,
                  serviceId: slot.serviceId ?? undefined,
                  modalityId: slot.modalityId ?? undefined,
                  capacity: slot.clientLimit,
                })}
              >
                <Icon name="plus" /> {slot.attendanceMode === 'collective' ? 'Abrir turma neste horário' : 'Agendar neste horário'}
              </button>
            </div>
          )}
        </article>
      )
    }

    if (slot.variant === 'completed') {
      return (
        <article
          className="appointment-card appointment-card--done appointment-card--completed"
          style={slot.color ? { borderLeftColor: slot.color } : undefined}
        >
          <h2>
            <span
              className="appointment-mark appointment-mark--done"
              style={slot.color ? { backgroundColor: slot.color } : undefined}
              aria-hidden="true"
            />
            {slot.title}
          </h2>
          <p><Icon name="check" /> Concluído · {slot.professionalName}</p>
        </article>
      )
    }

    const mark = attendanceMark(slot)
    const eligibleClients = slot.classDetails
      ? snapshot.clients.filter((client) => !slot.classDetails!.participantClientIds.includes(client.id))
      : []

    return (
      <article
        className={`appointment-card appointment-card--${mark}`}
        style={slot.color ? { borderLeftColor: slot.color } : undefined}
      >
        <header>
          <div>
            <h2>
              <span
                className={`appointment-mark appointment-mark--${mark}`}
                style={slot.color ? { backgroundColor: slot.color } : undefined}
                aria-hidden="true"
              />
              {slot.title}
            </h2>
            <p><Icon name="map-pin" /> {slot.place}</p>
          </div>
          <div className="appointment-card__badges">
            {slot.classDetails?.gridPurpose && (
              <span className="capacity-badge">{purposeLabels[slot.classDetails.gridPurpose]}</span>
            )}
            <span className={badgeClass(mark)}>{slot.badge}</span>
          </div>
        </header>
        <div className="client-confirmation">
          <span className="demo-avatar demo-avatar--four">{slot.initials}</span>
          <span><strong>{slot.client}</strong> {slot.note}</span>
        </div>
        {slot.classDetails && (
          <>
            <dl className="class-occupancy">
              <div><dt>Profissional</dt><dd>{slot.classDetails.professional}</dd></div>
              <div><dt>Duração</dt><dd>{slot.classDetails.durationMinutes} minutos</dd></div>
              <div><dt>Capacidade</dt><dd>{slot.classDetails.capacity} pacientes</dd></div>
              <div><dt>Reservados</dt><dd>{slot.classDetails.reserved}</dd></div>
              <div><dt>Disponíveis</dt><dd>{slot.classDetails.available}</dd></div>
            </dl>
            {slot.classDetails.canEnroll && (
              <div className="class-quick-enroll">
                {enrollingId === slot.classDetails.appointmentId ? (
                  <div className="class-quick-enroll__form">
                    <select
                      aria-label={`Selecionar paciente para ${slot.title}`}
                      value={enrollClientId}
                      onChange={(event) => setEnrollClientId(event.target.value)}
                    >
                      <option value="">Selecione um paciente</option>
                      {eligibleClients.map((client) => (
                        <option key={client.id} value={client.id}>{client.fullName}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="availability-slot__cta"
                      disabled={!enrollClientId}
                      onClick={() => void handleQuickEnroll(slot.classDetails!.appointmentId)}
                    >
                      Confirmar inclusão
                    </button>
                    <button
                      type="button"
                      className="class-quick-enroll__cancel"
                      onClick={() => { setEnrollingId(null); setEnrollClientId('') }}
                    >
                      Cancelar
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="availability-slot__cta"
                    onClick={() => { setEnrollingId(slot.classDetails!.appointmentId); setEnrollClientId(''); setEnrollStatus(null) }}
                  >
                    <Icon name="plus" /> Incluir paciente na turma
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </article>
    )
  }

  return (
    <section className="agenda-page" aria-labelledby="agenda-title">
      <header className="page-heading agenda-heading">
        <div>
          <p className="page-heading__eyebrow">{organization?.name ?? 'Agenda'}</p>
          <h1 id="agenda-title">Agenda</h1>
          <p>{selectedDate.fullLabel} · {appointmentCount === 1 ? '1 atendimento' : `${appointmentCount} atendimentos`}</p>
        </div>
        <button className="agenda-heading__action" type="button" onClick={() => openRealComposer()}>
          <Icon name="plus" /> Novo agendamento
        </button>
      </header>

      <div className="agenda-toolbar">
        <div className="agenda-toolbar__month">
          <button type="button" aria-label="Semana anterior" onClick={() => shiftWeek(-1)}><Icon name="chevron-left" /></button>
          <strong>{weekTitle(weekDays)}</strong>
          <button type="button" aria-label="Próxima semana" onClick={() => shiftWeek(1)}><Icon name="chevron-right" /></button>
        </div>
        <div className="agenda-toolbar__filters">
          {snapshot.professionals.length > 0 && (
            <label className="agenda-professional-filter">
              <span className="sr-only">Filtrar por profissional</span>
              <select
                aria-label="Filtrar agenda por profissional"
                value={professionalFilter}
                onChange={(event) => setProfessionalFilter(event.target.value)}
              >
                <option value="">Todos os profissionais</option>
                {snapshot.professionals.map((pro) => (
                  <option key={pro.id} value={pro.id}>{pro.displayName}</option>
                ))}
              </select>
            </label>
          )}
          {!professionalFilter && snapshot.professionals.length > 1 && (
            <div className="agenda-view-toggle" role="group" aria-label="Modo de visualização">
              <button
                type="button"
                aria-pressed={viewMode === 'timeline'}
                onClick={() => setViewMode('timeline')}
              >
                Lista
              </button>
              <button
                type="button"
                aria-pressed={viewMode === 'columns'}
                onClick={() => setViewMode('columns')}
              >
                Por profissional
              </button>
            </div>
          )}
          {isAdmin && hasWorkingHoursRules && (
            <button
              type="button"
              className="agenda-toolbar__toggle"
              aria-pressed={showAvailability}
              onClick={() => setShowAvailability((current) => !current)}
            >
              {showAvailability ? 'Ocultar expedientes' : 'Mostrar expedientes'}
            </button>
          )}
          <button className="agenda-toolbar__today" type="button" onClick={() => showDate(currentDay)}>Hoje</button>
        </div>
      </div>

      {enrollStatus && <p className="schedule-operations__message" role="status">{enrollStatus}</p>}

      <div className="date-picker" aria-label="Selecionar dia">
        {weekDays.map((date) => {
          const selected = selectedIso === date.iso
          return (
            <button
              className={`date-picker__day${selected ? ' date-picker__day--selected' : ''}`}
              type="button"
              key={date.iso}
              aria-pressed={selected}
              onClick={() => setSelectedIso(date.iso)}
            >
              <span>{date.weekday}</span><strong>{date.day}</strong>{date.today && <i aria-label="Hoje" />}
            </button>
          )
        })}
      </div>

      <div className="agenda-layout">
        {viewMode === 'columns' && !professionalFilter && columnsProfessionals.length > 1 ? (
          <div className="agenda-columns" aria-label={`Agenda por profissional em ${selectedDate.fullLabel}`}>
            {columnsProfessionals.map((pro) => {
              const proSlots = visibleSlots.filter((slot) => slot.professionalId === pro.id)
              return (
                <section key={pro.id} className="agenda-column" aria-label={`Agenda de ${pro.displayName}`}>
                  <header className="agenda-column__header">
                    <h2>{pro.displayName}</h2>
                    <span>{proSlots.filter((slot) => slot.variant !== 'availability').length} atend.</span>
                  </header>
                  {proSlots.length === 0 ? (
                    <p className="agenda-column__empty">Sem expediente ou agendamentos neste dia.</p>
                  ) : (
                    <div className="agenda-column__slots">
                      {proSlots.map((slot) => (
                        <div key={slot.id} className="agenda-column__slot">
                          <time>{slot.time}</time>
                          {renderSlot(slot)}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        ) : (
          <div className="agenda-timeline" aria-label={`Horários de ${selectedDate.fullLabel}`}>
            {visibleSlots.length === 0 ? (
              <EmptyState title="Nenhum atendimento neste dia" description="Os horários cadastrados para esta data aparecem aqui." />
            ) : visibleSlots.map((slot) => (
              <div key={slot.id} className={`timeline-row${slot.variant === 'completed' ? ' timeline-row--completed' : ''}`}>
                <time>{slot.time}</time>
                {renderSlot(slot)}
              </div>
            ))}
          </div>
        )}

        <aside className="agenda-sidebar" aria-label="Resumo do dia">
          <article><span className="agenda-sidebar__icon"><Icon name="calendar" /></span><div><span>Atendimentos</span><strong>{appointmentCount} no dia</strong></div></article>
          <div className="agenda-sidebar__legend">
            <h2>Legenda</h2>
            <span><i className="legend-dot legend-dot--confirmed" /> Confirmado</span>
            <span><i className="legend-dot legend-dot--available" /> Com vagas / Disponível</span>
            <span><i className="legend-dot legend-dot--full" /> Lotado</span>
            <span><i className="legend-dot legend-dot--done" /> Concluído</span>
          </div>
          {colorLegend.length > 0 && (
            <div className="agenda-sidebar__legend">
              <h2>Cores dos serviços</h2>
              {colorLegend.map((item) => (
                <span key={`${item.name}-${item.color}`}>
                  <i className="legend-dot" style={{ backgroundColor: item.color }} /> {item.name}
                </span>
              ))}
            </div>
          )}
        </aside>
      </div>

      <ScheduleOperations
        visibleFrom={weekDays[0].iso}
        visibleTo={weekDays[weekDays.length - 1].iso}
        preferredDate={selectedDate.iso}
        composeRequest={composeRequest}
        bookingPrefill={bookingPrefill}
        refreshToken={refreshToken}
        onSnapshot={handleScheduleSnapshot}
      />
    </section>
  )
}
