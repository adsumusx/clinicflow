import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgendaPage } from './AgendaPage'

const scheduleMocks = vi.hoisted(() => ({
  getSchedule: vi.fn(),
  listAvailability: vi.fn(),
  listScheduleGrids: vi.fn(),
  createScheduleGrid: vi.fn(),
  addAppointmentParticipant: vi.fn(),
  cancelAppointment: vi.fn(),
  createAppointment: vi.fn(),
  createAppointmentSeries: vi.fn(),
  createAvailability: vi.fn(),
  createClassAppointment: vi.fn(),
  updateAppointment: vi.fn(),
  updateAppointmentOccurrences: vi.fn(),
  updateAppointmentParticipantStatus: vi.fn(),
  updateAvailability: vi.fn(),
}))

const authState = vi.hoisted(() => ({
  roleCode: 'admin' as string,
}))

vi.mock('@/features/auth', () => ({
  useAuth: () => ({
    session: {
      organizationId: 'org-test',
      organizations: [{
        id: 'org-test',
        name: 'Clínica Serena',
        roleCode: authState.roleCode,
        permissions: ['schedule.read', 'schedule.manage'],
      }],
    },
  }),
}))

vi.mock('@/features/schedule', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/schedule')>()
  return {
    ...actual,
    ...scheduleMocks,
  }
})

function todayLocalIso() {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

function todayIsoWeekday() {
  const day = new Date().getDay()
  return day === 0 ? 7 : day
}

describe('AgendaPage - Visualização de expedientes e Nova grade multi-dia', () => {
  const today = todayLocalIso()
  const isoWeekday = todayIsoWeekday()
  const morningStart = new Date(`${today}T07:00:00`).toISOString()
  const morningEnd = new Date(`${today}T07:50:00`).toISOString()

  beforeEach(() => {
    vi.clearAllMocks()
    authState.roleCode = 'admin'
    scheduleMocks.getSchedule.mockResolvedValue({
      appointments: [
        {
          id: 'appt-1',
          appointmentType: 'class',
          status: 'scheduled',
          startsAt: morningStart,
          endsAt: morningEnd,
          capacity: 5,
          occupancy: 0,
          cancelledAt: null,
          client: null,
          equipment: [],
          participants: [],
          waitlist: [],
          professional: { id: 'pro-1', displayName: 'Bruna Eduarda Censi' },
          room: null,
          service: { id: null, name: 'Pilates', durationMinutes: 50, color: '#2563EB' },
          modalityId: 'mod-1',
          grid: { id: 'grid-1', name: 'Pilates', purpose: 'both' },
          unit: { id: 'unit-1', name: 'Matriz', timezone: 'America/Sao_Paulo' },
          recurrence: null,
        },
      ],
      professionals: [{ id: 'pro-1', displayName: 'Bruna Eduarda Censi' }],
      units: [{ id: 'unit-1', name: 'Matriz', timezone: 'America/Sao_Paulo' }],
      modalities: [{ id: 'mod-1', name: 'Pilates', color: '#2563EB' }],
      services: [{ id: 'svc-1', name: 'Sessão Pilates', durationMinutes: 50, modalityId: 'mod-1' }],
      rooms: [],
      equipment: [],
      clients: [],
    })
    scheduleMocks.listAvailability.mockResolvedValue({
      rules: [
        {
          id: 'rule-morning',
          active: true,
          kind: 'working_hours',
          label: 'Pilates Manhã',
          weekday: isoWeekday,
          localStartTime: '07:00:00',
          localEndTime: '10:00:00',
          startsAt: null,
          endsAt: null,
          timezone: 'America/Sao_Paulo',
          professionalId: 'pro-1',
          professionalName: 'Bruna Eduarda Censi',
          unitId: 'unit-1',
          unitName: 'Matriz',
          clientLimit: 5,
          modalityId: 'mod-1',
          modalityName: 'Pilates',
          serviceId: null,
          serviceName: null,
          attendanceMode: 'collective',
          color: '#2563EB',
        },
        {
          id: 'rule-evening',
          active: true,
          kind: 'working_hours',
          label: 'Pilates Noite',
          weekday: isoWeekday,
          localStartTime: '17:00:00',
          localEndTime: '20:00:00',
          startsAt: null,
          endsAt: null,
          timezone: 'America/Sao_Paulo',
          professionalId: 'pro-1',
          professionalName: 'Bruna Eduarda Censi',
          unitId: 'unit-1',
          unitName: 'Matriz',
          clientLimit: 5,
          modalityId: 'mod-1',
          modalityName: 'Pilates',
          serviceId: null,
          serviceName: null,
          attendanceMode: 'collective',
          color: '#2563EB',
        },
      ],
      professionals: [{ id: 'pro-1', displayName: 'Bruna Eduarda Censi' }],
      units: [{ id: 'unit-1', name: 'Matriz', timezone: 'America/Sao_Paulo' }],
      modalities: [{ id: 'mod-1', name: 'Pilates', color: '#2563EB' }],
      services: [{ id: 'svc-1', name: 'Sessão Pilates', durationMinutes: 50, modalityId: 'mod-1' }],
      rooms: [],
      equipment: [],
      clients: [],
    })
    scheduleMocks.listScheduleGrids.mockResolvedValue([])
  })

  it('oculta o expediente duplicado onde já há turma e permite ocultar todos os expedientes livres', async () => {
    render(<AgendaPage />)

    // Turma das 07:00 aparece normalmente no timeline
    expect(await screen.findByRole('heading', { level: 2, name: 'Pilates (Pilates)' })).toBeInTheDocument()

    // O expediente das 07:00–10:00 NÃO duplica sobre a turma das 07:00 no timeline
    expect(screen.queryByText(/Expediente · Matriz · 07:00–10:00/)).not.toBeInTheDocument()

    // O expediente livre das 17:00–20:00 aparece claramente identificado
    expect(screen.getByText(/Expediente · Matriz · 17:00–20:00/)).toBeInTheDocument()

    // Ao clicar em "Ocultar expedientes", também esconde os expedientes livres
    fireEvent.click(screen.getByRole('button', { name: 'Ocultar expedientes' }))
    expect(screen.queryByText(/Expediente · Matriz · 17:00–20:00/)).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Pilates (Pilates)' })).toBeInTheDocument()

    // Ao clicar em "Mostrar expedientes", volta a exibir o expediente livre das 17:00–20:00
    fireEvent.click(screen.getByRole('button', { name: 'Mostrar expedientes' }))
    expect(screen.getByText(/Expediente · Matriz · 17:00–20:00/)).toBeInTheDocument()
  })

  it('permite selecionar vários dias da semana ao criar uma Nova grade', async () => {
    scheduleMocks.createScheduleGrid.mockResolvedValue({
      id: 'grid-new-1',
      ids: ['grid-new-1', 'grid-new-2', 'grid-new-3'],
      gridsCreated: 3,
      appointmentsCreated: 24,
    })

    render(<AgendaPage />)

    expect(await screen.findByRole('button', { name: 'Nova grade' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Nova grade' }))

    fireEvent.change(screen.getByLabelText('Nome'), { target: { value: 'Pilates 07h' } })
    fireEvent.change(screen.getByLabelText('Profissional da grade'), { target: { value: 'pro-1' } })
    fireEvent.change(screen.getByLabelText('Unidade da grade'), { target: { value: 'unit-1' } })
    fireEvent.change(screen.getByLabelText(/^Modalidade/), { target: { value: 'mod-1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Seg, Qua e Sex' }))
    fireEvent.change(screen.getByLabelText('Horário da turma'), { target: { value: '07:00' } })

    fireEvent.click(screen.getByRole('button', { name: 'Criar grade e turmas' }))

    await waitFor(() => {
      expect(scheduleMocks.createScheduleGrid).toHaveBeenCalledWith(
        'org-test',
        expect.objectContaining({
          name: 'Pilates 07h',
          weekday: 1,
          weekdays: [1, 3, 5],
          localStartTime: '07:00',
        }),
      )
    })
    expect(await screen.findByText('3 grades criadas. 24 turmas vazias foram disponibilizadas na agenda.')).toBeInTheDocument()
  })

  it('oculta cards e botão de abertura de disponibilidade para perfis que não são admin', async () => {
    authState.roleCode = 'professional'

    render(<AgendaPage />)

    // A turma real continua visível normalmente
    expect(await screen.findByRole('heading', { level: 2, name: 'Pilates (Pilates)' })).toBeInTheDocument()

    // Nenhum card ou botão de abertura/gestão de expediente aparece para não-admin
    expect(screen.queryByText(/Expediente · Matriz · 17:00–20:00/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Ocultar expedientes|Mostrar expedientes/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Disponibilidade' })).not.toBeInTheDocument()
    expect(screen.queryByText('Disponibilidade e bloqueios')).not.toBeInTheDocument()
  })
})
