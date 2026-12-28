import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { uiModalsStore } from '../../stores/uiModalsStore'
import { ModalHosts } from '../appParts/ModalHosts'

describe('export report dialog', () => {
    afterEach(() => act(() => uiModalsStore.setExportReport(null)))

    it('lists every warning and closes', async () => {
        render(<ModalHosts />)
        expect(screen.queryByRole('dialog')).toBeNull()
        act(() => uiModalsStore.setExportReport({ title: 'ReBirth export', warnings: ['SYNTH A drive is not exported.', 'KICK EQ is not exported.'] }))
        expect(await screen.findByRole('dialog', { name: 'ReBirth export' })).toBeTruthy()
        expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
            'SYNTH A drive is not exported.',
            'KICK EQ is not exported.',
        ])
        fireEvent.click(screen.getByRole('button', { name: 'Close' }))
        expect(screen.queryByRole('dialog')).toBeNull()
    })
})
