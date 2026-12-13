package com.watchman.app.car.map

import org.junit.Assert.assertEquals
import org.junit.Test

class CarMapStateTest {

    @Test
    fun zoomButtonsStepExactlyOneLevelAndClampToMinMax() {
        val state = CarMapState()
        assertEquals(SlippyMap.DEFAULT_ZOOM, state.snapshot().zoom, 0.0)

        state.zoomIn()
        assertEquals(SlippyMap.DEFAULT_ZOOM + 1.0, state.snapshot().zoom, 0.0)
        state.zoomOut()
        state.zoomOut()
        assertEquals(SlippyMap.DEFAULT_ZOOM - 1.0, state.snapshot().zoom, 0.0)

        // Buttons can never leave MIN..MAX, and pan is untouched by zoom steps.
        state.update(-26.2041, 28.0473, emptyList(), onPatrol = false)
        state.applyScroll(40f, -25f)
        repeat(30) { state.zoomIn() }
        assertEquals(SlippyMap.MAX_ZOOM, state.snapshot().zoom, 0.0)
        assertEquals(40f, state.snapshot().panX, 0.0f)
        assertEquals(-25f, state.snapshot().panY, 0.0f)
        repeat(30) { state.zoomOut() }
        assertEquals(SlippyMap.MIN_ZOOM, state.snapshot().zoom, 0.0)
    }
}
