WeightEvent CheckWeightChange()
{
  //READ THE WEIGHT THERE
  if(abs(weightReading - lastWeightReading) > weightMarginOfError)
  {
    lastWeightReading = weightReading;
    timeSinceWeightChange = millis();
  }

  if(millis() - timeSinceWeightChange > CHECK_WEIGHT_TIME)
  {
    if(abs(weightReading - currentWeight) < weightMarginOfError) return WeightEvent::NOCHANGE;
    if(weightReading > currentWeight)
    {
      return WeightEvent::WEIGHTINCREASE;
    }
    else
    {
      return WeightEvent::WEIGHTDECREASE;
    }
  }
  return WeightEvent::NOCHANGE;
}

void ChangeWeight()
{
  //Send the difference in weight to the MQTT broker from here?
  //Alternatively could just send stuff straight to the backend from CheckWeightChange();
  weightDifference = currentWeight - weightReading;
  currentWeight = weightReading;
}